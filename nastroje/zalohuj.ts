import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { sha256 } from '../src/jadro/prilohy';
import { disk } from '../src/soubory/disk';
import type { Soubory } from '../src/soubory/rozhrani';
import { znackaR2 } from '../src/uloziste/totoznost';

interface Priloha { klic: string; otisk: string }

export async function zkopiruj(zdroj: Soubory, cil: Soubory, web: string, prilohy: AsyncIterable<Priloha> | Priloha[]) {
  const chybi: string[] = [];
  for await (const { klic, otisk } of prilohy) {
    if (!klic.startsWith('prilohy/' + web + '/') || !klic.split('/').every(k => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(k)))
      throw Error('cizi-priloha');
    let f, data;
    try {
      f = await zdroj.get(klic);
      if (!f) throw Error('chybi-priloha');
      data = new Uint8Array(await f.arrayBuffer());
      if (await sha256(data) !== otisk) throw Error('otisk');
    } catch {
      chybi.push(klic);
      continue;
    }
    // Chyba cílového disku musí zastavit celou zálohu.
    if (!await cil.put(klic, data, { customMetadata: f.customMetadata })) throw Error('zapis-prilohy');
  }
  // Volná místa a kurzory lze vytvořit znovu. Čekající text musí ukazovat na novou verzi rezervace.
  const zaklad = 'nouzove/' + web + '/';
  for (const prefix of [zaklad + 'ceka/', zaklad + 'vadne/', 'limity/' + web + '/']) {
    let cursor: string | undefined;
    do {
      const strana = await zdroj.list({ prefix, cursor, include: ['customMetadata'] });
      for (const { key } of strana.objects) {
        const f = await zdroj.get(key);
        if (!f) throw Error('chybi-objekt');
        const meta = { ...f.customMetadata };
        if (prefix === zaklad + 'ceka/') {
          if (!f.size || meta.mazani) continue;
          if (meta.misto?.startsWith(zaklad + 'mista/')) {
            const misto = await zdroj.get(meta.misto);
            if (!misto || misto.etag !== meta.etag) throw Error('chybi-rezervace');
            const nove = await cil.put(meta.misto, new Uint8Array(await misto.arrayBuffer()), { customMetadata: misto.customMetadata });
            if (!nove) throw Error('chyba-rezervace');
            meta.etag = nove.etag;
          }
        }
        await cil.put(key, new Uint8Array(await f.arrayBuffer()), { customMetadata: meta });
      }
      cursor = strana.truncated ? strana.cursor : undefined;
    } while (cursor);
  }
  return chybi;
}

export async function slozkaZaloh(adresar: string, zdroj: Soubory, web: string) {
  const uuid = await znackaR2(zdroj, web).cti();
  if (!uuid || !/^[a-zA-Z0-9-]{1,64}$/.test(uuid) || !/^[a-z0-9-]{1,40}$/.test(web)) throw Error('nesouhlasi-web');
  return { uuid, slozka: join(adresar, web, uuid) };
}

export async function overZalohu(dir: string, web: string, uuid: string) {
  const data = join(dir, 'soubory');
  if (!(await lstat(dir)).isDirectory() || !(await lstat(data)).isDirectory() ||
    !(await lstat(join(dir, 'databaze.dump'))).isFile() || await znackaR2(disk(data), web).cti() !== uuid)
    throw Error('nesouhlasi-web');
}

export async function zalohuj(db: Pool, zdroj: Soubory, web: string, adresar: string) {
  const den = new Date().toISOString().slice(0, 10);
  let pracovni: string | undefined;
  const c = await db.connect();
  c.on('error', () => console.warn('zaloha-spojeni'));
  try {
    // Tentýž snímek pro pg_dump a kontrolu příloh. Zámek během kopírování zastaví obnovu a mazání.
    await c.query('SELECT pg_advisory_lock(50702)');
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const r = (await c.query('SELECT uuid, pg_export_snapshot() AS snimek FROM totoznost WHERE web=$1', [web])).rows[0];
    const { slozka, uuid } = await slozkaZaloh(adresar, zdroj, web);
    if (!r || r.uuid !== uuid) throw Error('nesouhlasi-web');
    const cil = join(slozka, den);
    if (await lstat(cil).catch(e => { if (e.code !== 'ENOENT') throw e; })) {
      await overZalohu(cil, web, uuid);
      await c.query('COMMIT');
      return;
    }
    await mkdir(slozka, { recursive: true, mode: 0o700 });
    pracovni = await mkdtemp(join(slozka, '.priprava-'));
    const dump = join(pracovni, 'databaze.dump');
    await promisify(execFile)('pg_dump', ['-Fc', '--snapshot', r.snimek, '-f', dump]);
    await promisify(execFile)('pg_restore', ['--list', dump], { maxBuffer: 8 * 1024 * 1024 });
    const data = join(pracovni, 'soubory');
    await mkdir(data, { mode: 0o700 });
    const soubory = disk(data);
    await soubory.put('totoznost/' + web, r.uuid);
    async function* prilohy() {
      let za = '';
      for (;;) {
        const { rows } = await c.query<Priloha>('SELECT klic,otisk FROM prilohy WHERE klic > $1 ORDER BY klic LIMIT 500', [za]);
        yield* rows;
        if (rows.length < 500) return;
        za = rows[rows.length - 1].klic;
      }
    }
    const chybi = await zkopiruj(zdroj, soubory, web, prilohy());
    if (chybi.length) await writeFile(join(pracovni, 'chybi.txt'), chybi.join('\n') + '\n', { mode: 0o600 });
    await c.query('COMMIT');
    const hotovo = new Date();
    await utimes(pracovni, hotovo, hotovo);
    await rename(pracovni, cil);
    pracovni = undefined;
    if (chybi.length) console.warn('zaloha-neuplna', den, chybi.length);
    else console.log('zaloha-hotova', den);
  } finally {
    // Zavření spojení uvolní i zámek a případnou nedokončenou transakci.
    c.release(true);
    if (pracovni) await rm(pracovni, { recursive: true, force: true });
  }
}
