import { Pool } from 'pg';
import { readFile } from 'node:fs/promises';
import { kontrolaPg } from '../src/beh/kontrola';
import { dotaz } from '../nastroje/nasad';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrace, postgres } from '../src/uloziste/postgres';
import { fronta } from '../src/uloziste/ukoly-postgres';
import { FakeR2 } from './fakes';
import { ted, vstup, web, zkouskyDatabaze } from './databaze';

const url = process.env.TEST_PG_URL;
let zavri: (() => Promise<void>) | undefined;
afterEach(async () => { await zavri?.(); zavri = undefined; });

async function vytvor(site = web) {
  if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname) ||
    !['', '?sslmode=disable'].includes(new URL(url).search))
    throw Error('TEST_PG_URL musí být místní adresa bez parametrů nebo se sslmode=disable');
  const schema = 'test_' + crypto.randomUUID().replaceAll('-', '');
  const sprava = new Pool({ connectionString: url });
  const sql = new Pool({ connectionString: url, options: '-c search_path=' + schema });
  await sprava.query('CREATE SCHEMA ' + schema);
  zavri = async () => {
    await sql.end();
    try { await sprava.query('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await sprava.end(); }
  };
  const soubory = new FakeR2();
  await migrace(sql, soubory, web.id);
  const db = postgres(sql, soubory, site);
  return {
    db, sql, soubory,
    pocetPriloh: () => soubory.keys('prilohy/').length,
    pocetKopii: (stav: 'ceka' | 'vadne') => soubory.keys('nouzove/test/' + stav + '/').length,
    chybaPriloh(chyba: boolean) { soubory.putMode = chyba ? 'error' : 'ok'; },
    async vadnaKopie() {
      soubory.pageSize = 1;
      await soubory.put('nouzove/test/ceka/000', '{TEST-chyba');
    },
    async obsadMista(stav: string, n: number) {
      for (let i = 0; i < n; i++) await soubory.put('nouzove/test/mista/2026-12-16/' + stav + '/' + i,
        'TEST', { customMetadata: { id: 'TEST-' + i } });
    },
    async vypadek(kdy: 'pred' | 'behem' | 'konec') {
      if (kdy === 'pred') await sql.query('ALTER TABLE totoznost RENAME TO vypadek');
      if (kdy === 'behem') await sql.query('ALTER TABLE udalosti ADD CONSTRAINT porucha CHECK (false) NOT VALID');
      if (kdy === 'konec') await sql.query(`ALTER TABLE IF EXISTS vypadek RENAME TO totoznost;
        ALTER TABLE udalosti DROP CONSTRAINT IF EXISTS porucha`);
    },
    async nastav(druh: string, n: number) {
      await sql.query("INSERT INTO denni_limity VALUES ('2026-12-16', $1, $2)", [druh, n]);
    },
    async pocet(druh: string) {
      return (await sql.query("SELECT pocet FROM denni_limity WHERE den = '2026-12-16' AND druh = $1", [druh])).rows[0]?.pocet ?? 0;
    },
    pocty: () => Promise.all(['podani', 'prilohy', 'ukoly', 'denni_limity', 'udalosti'].map(async tabulka =>
      (await sql.query('SELECT count(*)::int AS n FROM ' + tabulka)).rows[0].n)),
  };
}

it('dotaz fronty přeskakuje zamčené řádky jen při hromadném odbavení', async () => {
  const dotazy: string[] = [];
  const c = { on() {}, off() {}, release() {}, async query(sql: string) {
    if (sql.includes('FOR UPDATE')) dotazy.push(sql);
    return { rows: [] };
  } };
  const f = fronta({ connect: async () => c, query: c.query } as unknown as Pool, web.id);
  await f.odbav(ted, async () => true, crypto.randomUUID());
  await f.odbav(ted, async () => true);
  expect(dotazy).toHaveLength(2);
  expect(dotazy[0]).not.toContain('SKIP LOCKED');
  expect(dotazy[1]).toContain('SKIP LOCKED');
});

if (!url) process.stderr.write('PostgreSQL přeskočeno – chybí TEST_PG_URL\n');
describe.skipIf(!url)('PostgreSQL', () => {
  zkouskyDatabaze('společná sada', vytvor);
  it('původní verze funguje po přidání indexu, kontrola nic neodešle ani nezanechá', async () => {
    const t = await vytvor(), klic = 'TEST-' + crypto.randomUUID();
    const a = vstup('overeno', Date.now());
    await t.db.prijmi(a);
    await t.sql.query(await readFile('migrations-postgres/0002_stari.sql', 'utf8'));
    expect((await t.db.prijmi(a)).druh).toBe('duplicita');
    expect((await t.db.prijmi(vstup('overeno', Date.now()))).druh).toBe('nove');
    const pred = await t.pocty();
    const req = dotaz('https://example.com', web.id, klic);
    expect((await kontrolaPg(req, web.id, klic, t.sql)).status).toBe(200);
    expect((await kontrolaPg(req, web.id, klic, t.sql)).status).toBe(404);
    expect(await t.pocty()).toEqual(pred);
  });
  it('okamžité odbavení počká na zámek duplicity a odešle jediný úkol bez další údržby', async () => {
    const { sql, db } = await vytvor(), v = vstup('neovereno');
    await db.prijmi({ ...v, ukoly: ['tym'] });
    const c = await sql.connect(), odesli = vi.fn(async () => true);
    let ihned: Promise<void> | undefined;
    try {
      await c.query('BEGIN');
      await c.query('SELECT id FROM podani WHERE id=$1 FOR UPDATE', [v.podani.id]);
      await db.odbav(ted, odesli);
      ihned = db.odbav(ted, odesli, v.podani.id);
      await vi.waitFor(async () => {
        const r = await c.query('SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))');
        expect(r.rowCount).toBe(1);
      });
      expect(odesli).not.toHaveBeenCalled();
    } finally {
      await c.query('ROLLBACK');
      c.release();
      await ihned;
    }
    expect(odesli).toHaveBeenCalledTimes(1);
  });
  it('výpadek po smazání první přílohy nezanechá neúplné podání a úklid doběhne příště', async () => {
    const t = await vytvor(), konec = ted + 1095 * 86_400_000;
    await t.db.prijmi(vstup('overeno', ted, true));
    await t.db.prijmi(vstup('overeno', ted, true));
    const smaz = t.soubory.delete.bind(t.soubory);
    t.soubory.delete = async klice => {
      await smaz([klice].flat()[0]);
      throw Error('TEST-výpadek');
    };
    await expect(t.db.uklid(konec)).rejects.toThrow('TEST-výpadek');
    expect((await t.pocty()).slice(0, 3)).toEqual([0, 0, 0]);
    expect(t.pocetPriloh()).toBe(1);
    t.soubory.delete = smaz;
    await t.db.uklid(konec);
    expect(t.pocetPriloh()).toBe(0);
  });
  it('migraci lze opakovat, cizí web se nepřipojí, souhrn vrací čísla', async () => {
    const t = await vytvor();
    await migrace(t.sql, t.soubory, web.id);
    await expect(migrace(t.sql, t.soubory, 'test-jiny')).rejects.toThrow();
    await t.db.prijmi(vstup('neovereno', ted));
    expect(await t.db.souhrn('2026-12-16')).toEqual({ prijato: 1, neovereno: 1, obnoveno: 0, ceka: 2, limit: 0, odlozeno: 0 });
  });
});
