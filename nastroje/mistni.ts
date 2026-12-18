import { existsSync, readFileSync } from 'node:fs';
import { mkdir, opendir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { prenosD1 } from '../src/uloziste/prenos-d1';
import { totoznost } from '../src/uloziste/totoznost';
import { slozky } from './archiv';
import type { Objekt, Parametry, UlozistePrechodu } from './prikazy';

// Stejné příkazy a transakce jako D1, místně nad SQLite v Node 24.
function sqlite(db: DatabaseSync) {
  function prepare(sql: string) {
    return { bind(...args: SQLInputValue[]) {
      const proved = () => ({ results: db.prepare(sql).all(...args) });
      return {
        proved, all: async () => proved(), first: async () => db.prepare(sql).get(...args),
        run: async () => ({ meta: db.prepare(sql).run(...args) }),
      };
    } };
  }
  async function batch(davka: { proved(): unknown }[]) {
    db.exec('BEGIN');
    try {
      const data = davka.map(x => x.proved());
      db.exec('COMMIT');
      return data;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return { prepare, batch } as unknown as D1Database;
}

async function cti(cesta: string) {
  try { return await readFile(cesta); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export async function mistni({ adresar, web, akce, zapis }: Parametry): Promise<UlozistePrechodu> {
  const r2 = join(adresar, 'r2'), cesta = join(adresar, web + '.sqlite');
  const existuje = existsSync(cesta);
  if (!existuje && akce === 'prehraj') throw Error('chybi-databaze');
  let db = new DatabaseSync(existuje && akce !== 'export' ? cesta : ':memory:', { readOnly: existuje && !zapis && akce !== 'export' });
  const schema = () => readFileSync('migrations-web/0001_podani.sql', 'utf8');
  if (!existuje && akce !== 'export') db.exec(schema());
  let prenos = prenosD1(sqlite(db), web);
  let vytvorit = !existuje;

  async function* zdroj(): AsyncGenerator<Objekt> {
    if (!(await stat(r2)).isDirectory()) throw Error('chybi-r2');
    for (const prefix of slozky(web)) {
      const slozka = join(r2, prefix);
      if (!existsSync(slozka)) continue;
      for await (const f of await opendir(slozka, { recursive: true })) {
        if (f.isDirectory()) continue;
        if (!f.isFile()) throw Error('neznamy-soubor');
        const soubor = join(f.parentPath, f.name);
        const klic = relative(r2, soubor).split(sep).join('/');
        const meta = await cti(join(adresar, 'meta', klic + '.json'));
        yield { klic, meta: meta ? JSON.parse(meta.toString('utf8')) : {}, data: await readFile(soubor) };
      }
    }
    const soubor = join(adresar, 'zaloha.sqlite');
    if (!existsSync(soubor)) return;
    const z = new DatabaseSync(soubor, { readOnly: true });
    try {
      for (const r of z.prepare('SELECT * FROM zaloha WHERE web = ?').iterate(web)) {
        const { telo, ...radek } = r;
        yield { klic: String(r.klic), data: Buffer.from(String(telo)), meta: { otisk: String(r.otisk) },
          zaloha: { ...radek, id: String(r.id), stav: String(r.stav) } };
      }
    } finally { z.close(); }
  }

  function cestaPrilohy(klic: string) {
    if (!klic.startsWith('prilohy/' + web + '/') || klic.split('/').some(s => !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(s)))
      throw Error('neplatna-cesta');
    return join(r2, klic);
  }
  return {
    zdroj, zavri: () => db.close(),
    nacti: id => prenos.nacti(id), seznam: () => prenos.seznam(), prehraj: prenos.prehraj,
    async overWeb(zalozit) {
      if (zalozit && vytvorit) {
        await writeFile(cesta, '', { flag: 'wx', mode: 0o600 });
        db.close();
        db = new DatabaseSync(cesta);
        db.exec(schema());
        prenos = prenosD1(sqlite(db), web);
        vytvorit = false;
      }
      const soubor = join(r2, 'totoznost', web);
      await totoznost(sqlite(db), web, {
        cti: async () => (await cti(soubor))?.toString('utf8') ?? null,
        async zaloz(uuid) {
          await mkdir(dirname(soubor), { recursive: true });
          await writeFile(soubor, uuid, { flag: 'wx', mode: 0o600 });
          return true;
        },
      }, zalozit);
    },
    vloz: r => prenos.vloz(r),
    soubor: klic => cti(cestaPrilohy(klic)),
    async pridej(klic, data) {
      const soubor = cestaPrilohy(klic);
      await mkdir(dirname(soubor), { recursive: true });
      try { await writeFile(soubor, data, { flag: 'wx', mode: 0o600 }); return true; }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw e;
      }
    },
  };
}
