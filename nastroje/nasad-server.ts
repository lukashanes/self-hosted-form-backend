// Linux, jedna služba systemd nebo Compose na web.
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { transakce } from '../src/uloziste/ukoly-postgres';
import { zkontroluj, type Cil } from './nasad';
import type { Balik } from './vydani';

export async function pripravServer(koren: string, b: Balik) {
  const cesta = await mkdtemp(join(koren, b.manifest.verze + '-'));
  await mkdir(join(cesta, 'migrations-postgres'));
  for (const [soubor, obsah] of Object.entries(b.soubory)) {
    if (soubor === 'server.mjs' || soubor.startsWith('migrations-postgres/'))
      await writeFile(join(cesta, soubor), obsah, { flag: 'wx', flush: true });
  }
  return cesta;
}

const spust = promisify(execFile);
export async function aktivni(koren: string, compose: boolean) {
  const odkaz = join(koren, 'aktivni'), obraz = join(dirname(koren), 'obraz');
  if (compose && !await lstat(odkaz).catch(e => {
    if (e.code !== 'ENOENT') throw e;
  })) return obraz;
  const cesta = await realpath(odkaz);
  if (dirname(cesta) !== koren && !(compose && cesta === obraz)) throw Error('odkaz-mimo-verze');
  return cesta;
}

export const znackaProcesu = (koren: string) => join(dirname(koren), 'proces', 'spusteno');

export function linux(adresar: string, web: string, port: number, klic: string, compose = false): Cil {
  if (!/^[a-z0-9-]{1,40}$/.test(web) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('server');
  const koren = resolve(adresar), odkaz = join(koren, 'aktivni');
  const sluzba = 'brana-' + web + '.service';
  async function databaze(proved: (c: PoolClient) => Promise<void>) {
    const db = new Pool({ connectionTimeoutMillis: 5000, statement_timeout: 30_000 });
    try {
      await transakce(db, async c => {
        await c.query('SELECT pg_advisory_xact_lock(50701)');
        if ((await c.query('SELECT web FROM totoznost WHERE jedina=1')).rows[0]?.web !== web) throw Error('jiny-web');
        await proved(c);
      });
    } finally { await db.end(); }
  }
  return {
    stav: () => aktivni(koren, compose),
    spusten: compose ? async cesta => {
      if (await aktivni(koren, true) !== cesta) throw Error('cizi-zmena');
      const proces = await readFile(znackaProcesu(koren), 'utf8').catch(e => {
        if (e.code !== 'ENOENT') throw e;
      });
      return proces === cesta;
    } : undefined,
    async bod() {
      const dump = join(compose ? '.aktualizace' : koren, randomUUID() + '.dump');
      await databaze(async c => {
        const { snimek } = (await c.query('SELECT pg_export_snapshot() AS snimek')).rows[0];
        await spust('pg_dump', ['-Fc', '--snapshot', snimek, '-f', dump]);
      });
      await spust('pg_restore', ['--list', dump], { maxBuffer: 8 * 1024 * 1024 });
      return dump;
    },
    migruj(b) {
      return databaze(async c => {
        for (const [soubor, sql] of Object.entries(b.soubory))
          if (soubor.startsWith('migrations-postgres/') && !soubor.includes('/0001_')) await c.query(sql);
      });
    },
    nahraj: b => pripravServer(koren, b),
    async vyzkousej(cesta, verze) {
      const env = { ...process.env };
      delete env.BRANA_TOKEN;
      delete env.BRANA_POTVRZENI;
      delete env.SMTP_PASSWORD;
      delete env.GS_HMAC;
      try {
        const { stdout } = await spust(process.execPath, ['server.mjs', 'zkouska', web, verze],
          { cwd: cesta, env, timeout: 30000, killSignal: 'SIGKILL', windowsHide: true });
        if (stdout.trim() !== 'zkouska-ok') throw Error();
      } catch { throw Error('zkouska-serveru'); }
    },
    async prepni(cesta) {
      const cil = await realpath(cesta);
      if (dirname(cil) !== koren && !(compose && cil === join(dirname(koren), 'obraz'))) throw Error('cizi-verze');
      const novy = join(koren, '.odkaz-' + randomUUID());
      await symlink(cil, novy, process.platform === 'win32' ? 'junction' : 'dir');
      await rename(novy, odkaz);
      if (!compose) await spust('systemctl', ['restart', sluzba], { timeout: 90_000 });
    },
    async kontrola() {
      try { return await zkontroluj((compose ? 'http://brana:' : 'http://127.0.0.1:') + port, web, klic); }
      catch (e) {
        if (!compose) {
          const stav = await spust('systemctl', ['show', '--property=ActiveState', '--value', sluzba],
            { timeout: 2000 }).catch(() => undefined);
          if (stav && ['failed', 'inactive'].includes(stav.stdout.trim())) throw Error('proces-skoncil');
        }
        throw e;
      }
    },
  };
}
