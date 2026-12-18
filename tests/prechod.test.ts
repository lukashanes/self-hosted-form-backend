import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { mistni } from '../nastroje/mistni';
import { prikaz } from '../nastroje/prikazy';
import { cloudflare } from '../nastroje/cloudflare';
import { expect, it, vi } from 'vitest';
import { handle, cron } from '../src/beh/worker';
import { FakeD1, GS_HMAC, GS_URL, prostredi } from './fakes';
import { ted, web } from './databaze';
import { den, prahaCas } from '../src/jadro/cas';
import { d1 } from '../src/uloziste/d1';

function priprav() {
  const t = prostredi({ sites: [web], now: ted, zaloha: true });
  const sql = new FakeD1('migrations-web/0001_podani.sql');
  Object.assign(t.env, { DB_TEST: sql, TS_TEST: 'TEST', GS_TEST_URL: GS_URL, GS_TEST_HMAC: GS_HMAC, ADMIN_TO: 'test-admin@example.com' });
  t.stav.tsHost = 'example.com';
  const d = { sites: [web], now: () => t.stav.now, fetch: t.fetch, cekej: async () => {} };
  const davka = () => cron(t.env, d);
  const zpravy = () => t.email.sent.filter(m => !m.to.includes('test-admin@example.com'));
  return { ...t, d, sql, davka, zpravy };
}

function dotaz(id = crypto.randomUUID(), site = web, soubor = false) {
  const data = JSON.stringify({ id, turnstile: 'platny', pole: { email: 'TEST-' + id + '@example.com', message: 'TEST-' + id } });
  const fd = new FormData();
  fd.set('data', data);
  if (soubor) fd.set('soubor', new File(['%PDF-TEST'], 'TEST.pdf'));
  return new Request('https://example.com/s/' + site.id + '/kontakt', {
    method: 'POST', headers: { Origin: 'https://example.com', ...(!soubor ? { 'Content-Type': 'application/json' } : {}) },
    body: soubor ? fd : data,
  });
}

it('bez vazby a při překlepu platí stará cesta, v nove bez vazby nouzový text', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'jiny';
  expect((await t.posli(dotaz())).status).toBe(200);
  delete t.env.DB_TEST;
  t.env.PRECHOD_TEST = 'dvoji-nove';
  expect((await t.posli(dotaz())).status).toBe(200);
  t.env.PRECHOD_TEST = 'nove';
  expect((await t.posli(dotaz())).status).toBe(200);
  expect(t.bucket.keys('podani/')).toHaveLength(2);
  expect(t.bucket.keys('nouzove/test/ceka/')).toHaveLength(1);
  t.env.DB_TEST = t.sql;
  await t.davka();
  expect(t.bucket.keys('nouzove/test/ceka/')).toHaveLength(0);
  expect(t.bucket.keys('podani/')).toHaveLength(2);
});

it.each(['dvoji-stare', 'dvoji-nove'])('pád před kopií v %s, opakování na opačné straně a návrat', async rezim => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = rezim;
  const stare = rezim === 'dvoji-stare';
  await t.davka();
  if (stare) t.sql.vypadek = true;
  else t.bucket.vypadek = true;
  expect((await t.posli(dotaz(id))).status).toBe(200);
  t.sql.vypadek = t.bucket.vypadek = false;
  expect(t.bucket.keys('podani/')).toHaveLength(stare ? 1 : 0);
  expect(t.sql.db.prepare('SELECT id FROM podani').all()).toHaveLength(stare ? 0 : 1);
  t.env.PRECHOD_TEST = stare ? 'dvoji-nove' : 'dvoji-stare';
  expect((await t.posli(dotaz(id))).status).toBe(200);
  t.stav.now += 600_000;
  await t.davka();
  t.env.PRECHOD_TEST = rezim;
  await t.davka();
  expect(t.bucket.keys('podani/')).toHaveLength(1);
  expect(t.sql.db.prepare('SELECT id FROM podani').all()).toEqual([{ id }]);
  expect(t.zpravy()).toHaveLength(2);
  expect(t.stav.gsVolani).toHaveLength(1);
});

it('pomalá D1 nezdrží odpověď R2 a cron doplní kopii i po návratu do stare', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'dvoji-stare';
  const blok = vi.spyOn(t.sql, 'batch').mockImplementation(() => new Promise<never>(() => {}));
  expect((await handle(dotaz(), t.env, { waitUntil() {} }, t.d)).status).toBe(200);
  blok.mockRestore();
  t.env.PRECHOD_TEST = 'stare';
  await t.davka();
  expect(t.sql.db.prepare('SELECT zdroj FROM podani').all()).toEqual([{ zdroj: 'import' }]);
  expect(t.sql.db.prepare('SELECT * FROM ukoly').all()).toHaveLength(0);
});

it('přepnutí s opakováním přes pražskou půlnoc nepřidá druhý objekt ani druhý e-mail', async () => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'dvoji-stare';
  t.sql.vypadek = true;
  await t.posli(dotaz(id));
  t.sql.vypadek = false;
  t.stav.now += 2000;
  t.env.PRECHOD_TEST = 'dvoji-nove';
  await t.posli(dotaz(id));
  await t.davka();
  expect(t.bucket.keys('podani/')).toHaveLength(1);
  expect(t.zpravy()).toHaveLength(2);
  expect(t.stav.gsVolani).toHaveLength(1);
});

it('sirotci až po sedmi dnech, po stránkách, jen bez odkazu a při funkční D1', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'nove';
  await t.posli(dotaz(crypto.randomUUID(), web, true));
  const [platny] = t.bucket.keys('prilohy/');
  const id = platny.split('/')[3], slozka = 'prilohy/test/' + den(ted) + '/' + id + '/';
  const stary = slozka + '1.pdf', sirotek = slozka + crypto.randomUUID() + '/1-TEST.pdf';
  await t.bucket.put(stary, 'TEST');
  await t.bucket.put(sirotek, 'TEST');
  const obj = t.bucket.obj.bind(t.bucket);
  t.bucket.obj = k => Object.assign(obj(k), { uploaded: new Date(ted) });
  const db = d1(t.sql as unknown as D1Database, t.env.BUCKET, web);
  const konec = ted + 7 * 86400000;
  await db.uklid(konec - 1);
  expect(t.bucket.keys('prilohy/')).toHaveLength(3);
  t.sql.vypadek = true;
  await expect(db.uklid(konec)).rejects.toThrow();
  t.sql.vypadek = false;
  await t.bucket.put('nouzove/test/ceka/' + id, 'TEST');
  await db.uklid(konec);
  expect(t.bucket.keys('prilohy/')).toHaveLength(3);
  await t.bucket.delete('nouzove/test/ceka/' + id);
  t.bucket.pageSize = 1;
  for (let i = 0; i < 4; i++) await db.uklid(konec);
  expect(t.bucket.keys('prilohy/').sort()).toEqual([platny, stary].sort());
});

it('chybné argumenty neotevřou ani úložiště', async () => {
  const otevri = vi.fn(), vypis = vi.fn();
  for (const prikazy of ['', 'import', 'export --archiv --zapis', 'porovnej --navic', 'prehraj --id TEST-1',
    'export --archiv TEST --web test', 'porovnej --zapis', 'prehraj --id TEST-1 --ukol vse']) {
    const [p, ...zbytek] = prikazy.split(' ');
    expect(await prikaz([p, '--web', 'test', '--adresar', 'TEST', ...zbytek], otevri, vypis)).toBe(2);
  }
  expect(otevri).not.toHaveBeenCalled();
});

it('celá cesta přes 510 starých podání, zálohu, oba směry výpadků a návrat', async () => {
  const t = priprav(), slozka = await mkdtemp('./TEST-');
  const vystup: string[] = [];
  const weby = [web, { ...web, id: 'test-2' }, { ...web, id: 'test-3' }];
  const dbs = weby.map(() => new FakeD1('migrations-web/0001_podani.sql'));
  t.d.sites = weby;
  const prijata = new Set<string>();
  const krok = async (web: string, akce: string, zapis = false, archiv = slozka + '/' + web) =>
    prikaz([akce, '--web', web, '--adresar', 'TEST', ...(['export', 'import'].includes(akce) ? ['--archiv', archiv] : []),
      ...(zapis ? ['--zapis'] : [])], async () => cloudflare(t.env.BUCKET, dbs[weby.findIndex(s => s.id === web)] as unknown as D1Database,
      web, t.env.ZALOHA), s => vystup.push(s));
  try {
    t.bucket.pageSize = 17;
    for (const [i, site] of weby.entries()) {
      const suffix = site.id.toUpperCase().replace('-', '_');
      t.env['DB_' + suffix] = dbs[i];
      for (let j = 0; j < 170; j++) {
        const id = crypto.randomUUID(), cas = ted - (j % 5 + 2) * 86400000;
        const denik = den(cas);
        const priloha = `prilohy/${site.id}/${denik}/${id}/1.pdf`;
        const klic = `${j % 11 ? 'podani' : 'podezrele'}/${site.id}/${denik}/${id}.json`;
        const stav = j % 11 ? 'neovereno' : 'podezrele';
        const p = { id, web: site.id, formular: 'kontakt', stav, prijato_utc: new Date(cas).toISOString(),
          pole: { email: 'test@example.com', message: 'TEST-soukrome' },
          ...(j % 4 ? {} : { prilohy: [{ pole: 'soubor', klic: priloha, nazev: 'TEST.pdf', typ: 'application/pdf', bajtu: 9 }] }) };
        if (p.prilohy) await t.bucket.put(priloha, '%PDF-TEST');
        if (j === 1) t.d1.db.prepare('INSERT INTO zaloha(web,id,den,klic,telo,otisk,vytvoreno,stav) VALUES(?,?,?,?,?,?,?,?)')
          .run(site.id, id, denik, klic, JSON.stringify(p), 'TEST-1', p.prijato_utc, 'odlozeno');
        else await t.bucket.put(klic, JSON.stringify(p), { customMetadata: { stav, email: ['ano', 'ceka', 'limit', 'ne'][j % 4] } });
      }
      expect(await krok(site.id, 'export')).toBe(0);
      expect(await krok(site.id, 'export', true)).toBe(0);
      const m = JSON.parse(await readFile(slozka + '/' + site.id + '/manifest.json', 'utf8'));
      expect(m.pocty).toMatchObject({ podani: 170, prilohy: 43, zaloha: 1 });
      expect(await krok(site.id, 'import')).toBe(0);
      expect(dbs[i].db.prepare('SELECT * FROM podani').all()).toHaveLength(0);
      expect(await krok(site.id, 'porovnej')).toBe(1);
      const [soubor] = t.bucket.keys('prilohy/' + site.id + '/');
      await t.bucket.delete(soubor);
      expect(await krok(site.id, 'import', true)).toBe(0);
      expect(await (await t.bucket.get(soubor))?.arrayBuffer()).toEqual(new TextEncoder().encode('%PDF-TEST').buffer);
      expect(await krok(site.id, 'import', true)).toBe(0);
      expect(await krok(site.id, 'porovnej')).toBe(0);
      expect(dbs[i].db.prepare('SELECT * FROM ukoly').all()).toHaveLength(0);
      expect(dbs[i].db.prepare('SELECT DISTINCT co FROM udalosti WHERE co LIKE \'email-%\'').all()).toHaveLength(4);
    }
    const cekani: Promise<unknown>[] = [], odpovedi: Promise<void>[] = [];
    for (const rezim of ['dvoji-stare', 'dvoji-nove', 'nove', 'dvoji-nove', 'dvoji-stare']) {
      for (const [i, site] of weby.entries()) {
        t.env['PRECHOD_' + site.id.toUpperCase().replace('-', '_')] = rezim;
        dbs[i].vypadek = rezim === 'dvoji-stare';
        if (rezim === 'dvoji-nove') t.bucket.putMode = 'error';
        for (let j = 0; j < 3; j++) {
          const id = crypto.randomUUID();
          odpovedi.push(handle(dotaz(id, site, j === 0), t.env, { waitUntil: p => { cekani.push(p); } }, t.d).then(r => {
            expect(r.status).toBe(200);
            prijata.add(id);
          }));
        }
      }
      await Promise.all(odpovedi);
      await Promise.all(cekani);
      for (const d of dbs) d.vypadek = false;
      t.bucket.putMode = 'ok';
    }
    t.stav.now += 600_000;
    for (let i = 0; i < 16; i++) await t.davka();
    expect(prijata.size).toBe(45);
    for (const [i, site] of weby.entries()) {
      expect(await krok(site.id, 'porovnej')).toBe(0);
      const radky = dbs[i].db.prepare('SELECT id FROM podani').all();
      expect(radky).toHaveLength(185);
      for (const r of radky) prijata.delete(String(r.id));
    }
    expect(prijata.size).toBe(0);
    const tym = t.zpravy().filter(m => m.to.includes(web.team));
    expect(tym).toHaveLength(45);
    expect(new Set(tym.map(m => m.text.match(/TEST-([a-f0-9-]{36})/)?.[1])).size).toBe(45);
    const potvrzeni = t.zpravy().filter(m => !m.to.includes(web.team));
    expect(potvrzeni).toHaveLength(45);
    expect(new Set(potvrzeni.map(m => m.to[0])).size).toBe(45);
    expect(new Set(t.stav.gsVolani.map(x => JSON.parse(x.data).id)).size).toBe(45);
    expect(t.stav.gsVolani).toHaveLength(45);
    expect(vystup.join(' ')).not.toMatch(/soukrome|example.com|TEST.pdf/);
  } finally {
    await rm(slozka, { recursive: true, force: true });
  }
}, 30000);

it('přehrání vrátí do fronty jen zvolený úkol a suchý běh nic nezmění', async () => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'nove';
  await t.posli(dotaz(id));
  await t.posli(dotaz());
  const otevri = async () => cloudflare(t.env.BUCKET, t.sql as unknown as D1Database, 'test');
  const args = ['prehraj', '--adresar', '.', '--web', 'test', '--id', id, '--ukol', 'tym'];
  const cekaji = () => t.sql.db.prepare("SELECT podani_id, druh FROM ukoly WHERE stav = 'ceka'").all();
  expect(await prikaz(args, otevri, vi.fn())).toBe(0);
  expect(cekaji()).toHaveLength(0);
  expect(await prikaz([...args, '--zapis'], otevri, vi.fn())).toBe(0);
  expect(cekaji()).toEqual([{ podani_id: id, druh: 'tym' }]);
  expect(await prikaz([...args, '--zapis'], otevri, vi.fn())).toBe(1);
});

it('místní archiv ověří každý bajt, nezmění kolizi a vypíše sirotka i vadné ID bez dat', async () => {
  const dir = await mkdtemp('./TEST-'), archiv = dir + '/archiv';
  const id = crypto.randomUUID(), denik = dir + '/r2/podani/test/' + den(ted);
  const prilohy = dir + '/r2/prilohy/test/' + den(ted) + '/' + id;
  const log: string[] = [];
  const spust = (akce: string, zapis = false) => prikaz([akce, '--web', 'test', '--adresar', dir,
    ...(akce === 'porovnej' ? [] : ['--archiv', archiv]), ...(zapis ? ['--zapis'] : [])], mistni, s => log.push(s));
  try {
    await mkdir(denik, { recursive: true });
    await mkdir(prilohy, { recursive: true });
    const text = (v: string) => JSON.stringify({ id, web: 'test', formular: 'kontakt', stav: 'overeno', pole: { message: v } });
    await writeFile(denik + '/' + id + '.json', text('TEST-soukrome'));
    expect(await spust('export', true)).toBe(0);
    expect(await spust('import', true)).toBe(0);
    expect(await spust('porovnej')).toBe(1);
    expect(log.join(' ')).toContain(id + ' chybi-metadata-email');
    const meta = dir + '/meta/podani/test/' + den(ted);
    await mkdir(meta, { recursive: true });
    await writeFile(meta + '/' + id + '.json.json', '{"email":"ne"}');
    expect(await spust('porovnej')).toBe(0);
    await writeFile(denik + '/' + id + '.json', text('TEST-zmena'));
    await writeFile(denik + '/TEST-chyba.json', '{TEST-soukrome');
    await writeFile(prilohy + '/TEST-soukrome.pdf', 'TEST');
    expect(await spust('porovnej')).toBe(1);
    expect(log.join(' ')).toContain(id + ' lisi-se');
    expect(log.join(' ')).toContain(id + ' navic-priloha');
    expect(log.join(' ')).toContain('TEST-chyba neplatny-json');
    expect(log.join(' ')).not.toMatch(/soukrome|zmena/);
    const m = JSON.parse(await readFile(archiv + '/manifest.json', 'utf8'));
    await writeFile(archiv + '/' + m.objekty[0].otisk, 'TEST-chyba');
    expect(await spust('import', true)).toBeGreaterThan(0);
    expect(log.join(' ')).toContain(id + ' poskozeny-archiv');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('při obnově nouzového textu po přechodu na nove zůstane původní požadavek na kopii', async () => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'dvoji-nove';
  t.sql.vypadek = true;
  expect((await t.posli(dotaz(id))).status).toBe(200);
  t.env.PRECHOD_TEST = 'nove';
  t.sql.vypadek = false;
  await t.davka();
  expect(t.bucket.keys('podani/')).toHaveLength(1);
  expect(t.bucket.json(t.bucket.keys('podani/')[0])).toMatchObject({ id, cesta: 'zaloha' });
});

it('po návratu vazby doplní cron i podání přijaté při chybějící vazbě dvojího režimu', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'dvoji-nove';
  delete t.env.DB_TEST;
  expect((await t.posli(dotaz())).status).toBe(200);
  t.env.DB_TEST = t.sql;
  await t.davka();
  expect(t.sql.db.prepare('SELECT zdroj FROM podani').all()).toEqual([{ zdroj: 'import' }]);
});

it('pomalá kopie do R2 nezdrží odpověď, další požadavek může přijít už v novém režimu', async () => {
  const t = priprav(), id = crypto.randomUUID(), id2 = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'dvoji-nove';
  const put = t.bucket.put.bind(t.bucket);
  let uvolni!: () => void;
  const cekani = new Promise<void>(r => { uvolni = r; });
  t.bucket.put = async (k, ...args) => {
    if (k.startsWith('podani/') && k.includes(id)) await cekani;
    return put(k, ...args);
  };
  const pozadi: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pozadi.push(p); } };
  expect((await handle(dotaz(id), t.env, ctx, t.d)).status).toBe(200);
  t.env.PRECHOD_TEST = 'dvoji-stare';
  expect((await handle(dotaz(id2), t.env, ctx, t.d)).status).toBe(200);
  expect(t.bucket.keys('podani/')).toHaveLength(1);
  uvolni();
  await Promise.all(pozadi);
  await t.davka();
  expect(t.bucket.keys('podani/')).toHaveLength(2);
  expect(t.zpravy()).toHaveLength(4);
  expect(t.stav.gsVolani).toHaveLength(2);
});

it('cron neodešle Tabulku z R2, když značku před pádem získala databáze', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'dvoji-nove';
  await t.posli(dotaz());
  const m = t.bucket.data.get(t.bucket.keys('podani/')[0])!.customMetadata;
  delete m.kopie;
  m.email = 'ceka';
  t.env.PRECHOD_TEST = 'dvoji-stare';
  t.stav.now += 600_000;
  await t.davka();
  expect(t.stav.gsVolani).toHaveLength(1);
  expect(t.zpravy()).toHaveLength(2);
});

it('ani prázdná nová D1 nesmaže soubor, na který ukazuje podání v R2', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'dvoji-nove';
  await t.posli(dotaz(crypto.randomUUID(), web, true));
  const obj = t.bucket.obj.bind(t.bucket);
  t.bucket.obj = k => Object.assign(obj(k), { uploaded: new Date(ted) });
  t.env.DB_TEST = new FakeD1('migrations-web/0001_podani.sql');
  t.stav.now += 8 * 86400000;
  await t.davka();
  expect(t.bucket.keys('prilohy/')).toHaveLength(1);
});

it('opakování před kopií s přílohou a jiným časem sjednotí oba záznamy, po týdnu zmizí jen nepoužitý pokus', async () => {
  const t = priprav(), id = crypto.randomUUID();
  const obj = t.bucket.obj.bind(t.bucket);
  t.bucket.obj = k => Object.assign(obj(k), { uploaded: new Date(ted) });
  t.env.PRECHOD_TEST = 'dvoji-stare';
  t.sql.vypadek = true;
  expect((await t.posli(dotaz(id, web, true))).status).toBe(200);
  t.sql.vypadek = false;
  t.stav.now += 500;
  t.env.PRECHOD_TEST = 'dvoji-nove';
  expect((await t.posli(dotaz(id, web, true))).status).toBe(200);
  t.stav.now += 8 * 86400000;
  await t.davka();
  await t.davka();
  expect(t.zpravy()).toHaveLength(2);
  expect(t.stav.gsVolani).toHaveLength(1);
  const u = cloudflare(t.env.BUCKET, t.sql as unknown as D1Database, 'test');
  expect(await prikaz(['porovnej', '--web', 'test', '--adresar', '.'], async () => u, vi.fn())).toBe(0);
  expect(t.bucket.keys('prilohy/')).toHaveLength(1);
});

it('povýšení živé kopie zachová dřívější čas, přílohy i odmítnutí, bez úkolů', async () => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'dvoji-stare';
  await t.posli(dotaz(id, web, true));
  const k = t.bucket.keys('podani/')[0];
  const p = t.bucket.json(k);
  t.sql.db.exec("UPDATE podani SET stav = 'neovereno', prijato = prijato - 100, odmitnute = '[{\"nazev\":\"TEST\",\"duvod\":\"limit\"}]'; DELETE FROM prilohy");
  await t.davka();
  const u = cloudflare(t.env.BUCKET, t.sql as unknown as D1Database, 'test');
  const vysledek = { ...p, prijato_utc: new Date(ted - 100).toISOString(), prijato_praha: prahaCas(ted - 100) };
  expect((await u.nacti(id))?.podani).toEqual(vysledek);
  expect(t.bucket.json(k)).toEqual(vysledek);
  expect(t.sql.db.prepare('SELECT * FROM ukoly').all()).toHaveLength(0);
});

it('porovnání nemůže projít, když je přijaté podání jen v nouzové kopii', async () => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'dvoji-nove';
  t.sql.vypadek = true;
  expect((await t.posli(dotaz(id))).status).toBe(200);
  t.sql.vypadek = false;
  const log: string[] = [];
  const u = cloudflare(t.env.BUCKET, t.sql as unknown as D1Database, 'test');
  const porovnej = () => prikaz(['porovnej', '--web', 'test', '--adresar', '.'], async () => u, s => log.push(s));
  expect(await porovnej()).toBe(1);
  expect(log.join(' ')).toContain(id + ' nouzova-ceka');
  await t.davka();
  expect(await porovnej()).toBe(0);
});

it('zámek mazání nouzové kopie vyprší podle předaných hodin', async () => {
  const t = priprav(), klic = 'nouzove/test/ceka/' + crypto.randomUUID();
  t.env.PRECHOD_TEST = 'nove';
  t.stav.now = Date.parse('2020-01-01T10:00:00Z');
  await t.bucket.put(klic, 'TEST', { customMetadata: { mazani: String(t.stav.now + 180_000) } });
  await t.davka();
  expect(t.bucket.data.has(klic)).toBe(true);
  t.stav.now += 180_001;
  await t.davka();
  expect(t.bucket.data.has(klic)).toBe(false);
});

it('starší JSON bez doD1 i bez otisku sjednotí cron podle dopočteného otisku', async () => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'stare';
  t.stav.ts = 'invalid';
  await t.posli(dotaz(id));
  const k = t.bucket.keys('podani/')[0];
  delete t.bucket.data.get(k)!.customMetadata.otisk;
  t.env.PRECHOD_TEST = 'nove';
  t.stav.ts = 'ok';
  await t.posli(dotaz(id));
  await t.davka();
  expect(t.bucket.json(k).stav).toBe('overeno');
  expect(await nastroj(t)).toBe(0);
  // Neověřený pokus v R2 poslal jen týmu. Ověřená D1 má navíc potvrdit návštěvníkovi.
  t.stav.now += 11 * 60_000;
  await t.davka();
  expect(t.zpravy().map(m => m.to[0]).sort()).toEqual(['TEST-' + id + '@example.com', web.team].sort());
  expect(t.sql.db.prepare("SELECT druh FROM ukoly WHERE stav != 'hotovo'").all()).toHaveLength(0);
  expect(t.stav.gsVolani).toHaveLength(1);
});

it('návrat cizí D1 po zápisu nouzové kopie nesmí přečíst ani zkopírovat cizí podání', async () => {
  const t = priprav(), id = crypto.randomUUID(), jiny = { ...web, id: 'test-2' };
  t.d.sites = [jiny];
  Object.assign(t.env, { DB_TEST_2: t.sql, PRECHOD_TEST_2: 'nove' });
  await t.davka();
  t.sql.db.prepare(`INSERT INTO podani (id, formular, prijato, stav, pole, stranka, otisk, zdroj, smazat_po, turnstile, zapis)
    VALUES (?, 'kontakt', ?, 'overeno', '{}', '', 'TEST-otisk', 'zive', ?, 'overeno', 'TEST-cizi')`).run(id, ted, ted + DEN);
  t.d.sites = [web];
  t.env.PRECHOD_TEST = 'dvoji-nove';
  t.sql.vypadek = true;
  const put = t.bucket.put.bind(t.bucket);
  t.bucket.put = async (k, ...args) => {
    if (k.startsWith('nouzove/test/ceka/')) t.sql.vypadek = false;
    return put(k, ...args);
  };
  expect((await t.posli(dotaz(id))).status).toBe(200);
  expect(t.bucket.keys('nouzove/test/ceka/')).toHaveLength(1);
  expect(t.bucket.keys('podani/test/')).toHaveLength(0);
});

it('při ztrátě obou značek se neprázdná D1 sama nespáruje', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'nove';
  await t.posli(dotaz(crypto.randomUUID(), web, true));
  t.sql.db.exec('DELETE FROM totoznost');
  await t.bucket.delete('totoznost/test');
  t.stav.now += 1096 * DEN;
  await t.davka();
  expect(t.bucket.keys('prilohy/')).toHaveLength(1);
  expect(t.bucket.data.has('totoznost/test')).toBe(false);
  expect(t.sql.db.prepare('SELECT * FROM totoznost').all()).toHaveLength(0);
});

it('změna totožnosti během kontroly sirotků zastaví mazání před posledním zápisem', async () => {
  const t = priprav();
  stari(t);
  t.env.PRECHOD_TEST = 'nove';
  await t.posli(dotaz(crypto.randomUUID(), web, true));
  t.sql.db.exec('DELETE FROM podani');
  t.stav.now += 36 * DEN;
  const list = t.bucket.list.bind(t.bucket);
  t.bucket.list = async o => {
    if (o?.prefix === 'prilohy/test/') await t.bucket.put('totoznost/test', 'TEST-zamena');
    return list(o);
  };
  await t.davka();
  expect(t.bucket.keys('prilohy/')).toHaveLength(1);
  expect(t.email.sent.filter(m => m.to.includes('test-admin@example.com'))).toHaveLength(1);
});

it('stejný čas, stav i počet souborů při nezávislém příjmu nezakryjí různé klíče', async () => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'stare';
  await t.posli(dotaz(id, web, true));
  t.env.PRECHOD_TEST = 'nove';
  await t.posli(dotaz(id, web, true));
  expect(await nastroj(t)).toBe(1);
  await t.davka();
  expect(await nastroj(t)).toBe(0);
  expect(t.bucket.keys('prilohy/')).toHaveLength(2);
  const pokus = t.bucket.keys('prilohy/').find(k => k.split('/').length === 6)!;
  await t.bucket.put(pokus, 'TEST-poškozeno');
  expect(await nastroj(t)).toBe(1);
});

it('nástroje rozpoznají povýšení s první přílohou až po půlnoci', async () => {
  const t = priprav(), id = crypto.randomUUID();
  t.env.PRECHOD_TEST = 'dvoji-nove';
  await t.davka();
  t.stav.ts = 'invalid';
  t.bucket.putMode = 'error';
  await t.posli(dotaz(id, web, true));
  t.bucket.putMode = 'ok';
  t.stav.ts = 'ok';
  t.stav.now += 2000;
  await t.posli(dotaz(id, web, true));
  await t.davka();
  expect(t.sql.db.prepare('SELECT prijato, stav FROM podani').get()).toEqual({ prijato: ted, stav: 'overeno' });
  expect(t.bucket.keys('prilohy/')).toHaveLength(1);
  expect(await nastroj(t)).toBe(0);
});

it('porovnej a import odmítnou cizí D1 ještě před čtením podání', async () => {
  const t = priprav(), dir = await mkdtemp('./TEST-'), archiv = dir + '/archiv';
  try {
    t.d.sites = [{ ...web, id: 'test-2' }];
    t.env.DB_TEST_2 = t.sql;
    await t.davka();
    await t.posli(dotaz());
    expect(await nastroj(t, 'export', archiv, true)).toBe(0);
    const sql = vi.spyOn(t.sql, 'prepare');
    expect(await nastroj(t)).toBe(2);
    expect(await nastroj(t, 'import', archiv, true)).toBe(2);
    expect(sql.mock.calls.some(([s]) => /FROM podani|INTO podani/i.test(s))).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each([1, 2, 17, 40, 63, 83, 106, 2026])('náhodné přepínání, opakování a výpadky, semínko %i', async seminko => {
  const t = priprav(), poruchy = seminko % 2 === 0;
  let stav = seminko;
  const los = (n: number) => Math.floor(((stav = (Math.imul(stav, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n);
  const rezimy = ['stare', 'nove', 'dvoji-stare', 'dvoji-nove'];
  const ids = Array.from({ length: 10 }, (_, i) => '12345678-1234-4000-8000-' + String(seminko * 100 + i).padStart(12, '0') as ReturnType<typeof crypto.randomUUID>);
  const kroky = ids.flatMap((id, i) => [0, 1, 2, 3].map(j => ({ id, i, j })));
  await t.davka();
  while (kroky.length) {
    const [{ id, i, j }] = kroky.splice(los(kroky.length), 1);
    t.env.PRECHOD_TEST = rezimy[j];
    t.stav.now += 300;
    t.stav.ts = (i + j) % 2 ? 'invalid' : 'ok';
    const chyba = poruchy ? los(5) : 0;
    t.sql.vypadek = chyba === 1;
    t.bucket.vypadek = chyba === 2;
    expect((await t.posli(dotaz(id, web, i % 3 === 0))).status).toBe(200);
    t.sql.vypadek = t.bucket.vypadek = false;
    if (!los(4)) await t.davka();
  }
  t.env.PRECHOD_TEST = 'dvoji-nove';
  for (let i = 0; i < 6; i++) {
    t.stav.now += 600_000;
    await t.davka();
  }
  const log: string[] = [];
  expect(await nastroj(t, 'porovnej', undefined, false, log), log.join(' ')).toBe(0);
  expect(t.sql.db.prepare('SELECT id FROM podani ORDER BY id').all()).toEqual(ids.map(id => ({ id })));
  if (!poruchy) for (const id of ids) {
    const tym = t.zpravy().filter(m => m.to.includes(web.team) && m.text.includes(id));
    expect(tym.length).toBeGreaterThan(0);
    if (tym.length > 1) {
      expect(tym).toHaveLength(2);
      expect(tym[0].subject).toContain('Neověřeno');
      expect(tym[0].attachments).toBeUndefined();
      expect(tym[1].attachments).toHaveLength(1);
    }
    expect(t.zpravy().filter(m => m.to.includes('TEST-' + id + '@example.com')).length).toBeLessThanOrEqual(1);
    expect(t.stav.gsVolani.filter(x => JSON.parse(x.data).id === id)).toHaveLength(1);
  }
});

const DEN = 86_400_000;
type Test = ReturnType<typeof priprav>;
function stari(t: Test) {
  const obj = t.bucket.obj.bind(t.bucket);
  t.bucket.obj = k => Object.assign(obj(k), { uploaded: new Date(ted) });
}

it('první souběžný příjem založí jedinou totožnost, prázdná náhrada ji nesmí převzít', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'nove';
  stari(t);
  await Promise.all(Array.from({ length: 5 }, () => t.posli(dotaz(crypto.randomUUID(), web, true))));
  expect(t.bucket.keys('prilohy/')).toHaveLength(5);
  const cizi = new FakeD1('migrations-web/0001_podani.sql');
  t.env.DB_TEST = cizi;
  t.stav.now += 40 * DEN;
  await Promise.all([t.davka(), t.davka()]);
  expect(t.bucket.keys('prilohy/')).toHaveLength(5);
  const radek = t.sql.db.prepare('SELECT web, uuid FROM totoznost').get()!;
  expect(radek.web).toBe('test');
  expect(radek.uuid).toMatch(/^[a-f0-9-]{36}$/);
  expect(t.bucket.data.get('totoznost/test')?.body).toBe(radek.uuid);
  expect(cizi.db.prepare('SELECT * FROM totoznost').all()).toHaveLength(0);
  expect(t.email.sent.filter(m => m.to.includes('test-admin@example.com'))).toHaveLength(1);
});

it('neshoda UUID i chybějící značka zastaví retenci a upozorní jednou za pražský den', async () => {
  const t = priprav();
  t.env.PRECHOD_TEST = 'nove';
  await t.posli(dotaz(crypto.randomUUID(), web, true));
  t.stav.now += 1096 * DEN;
  await t.bucket.put('totoznost/test', 'TEST-cizi');
  await t.davka();
  await t.davka();
  expect(t.bucket.data.get('totoznost/test')?.body).toBe('TEST-cizi');
  expect(t.bucket.keys('prilohy/')).toHaveLength(1);
  await t.bucket.delete('totoznost/test');
  t.stav.now += 2000;
  await t.davka();
  expect(t.bucket.data.has('totoznost/test')).toBe(false);
  expect(t.sql.db.prepare('SELECT id FROM podani').all()).toHaveLength(1);
  expect(t.email.sent.filter(m => m.to.includes('test-admin@example.com'))).toHaveLength(2);
});

it.each(['stare', 'dvoji-stare', 'dvoji-nove', 'nove'])('cizí vazba v %s funguje jako chybějící, cron nesáhne na cizí frontu', async rezim => {
  const t = priprav(), jiny = { ...web, id: 'test-2' };
  t.d.sites = [jiny];
  Object.assign(t.env, { DB_TEST_2: t.sql, PRECHOD_TEST_2: 'nove' });
  await t.davka();
  t.d.sites = [web];
  t.env.PRECHOD_TEST = rezim;
  const sql = vi.spyOn(t.sql, 'prepare');
  expect((await t.posli(dotaz())).status).toBe(200);
  await t.davka();
  expect(t.sql.db.prepare('SELECT id FROM podani').all()).toHaveLength(0);
  expect(t.bucket.keys('podani/test/')).toHaveLength(rezim === 'nove' ? 0 : 1);
  expect(t.bucket.keys('nouzove/test/ceka/')).toHaveLength(rezim === 'nove' ? 1 : 0);
  expect(t.email.sent.filter(m => m.to.includes('test-admin@example.com'))).toHaveLength(1);
  expect(sql.mock.calls.some(([s]) => /FROM (ukoly|prilohy)|INTO podani/i.test(s))).toBe(false);
});

it('po obnově téže D1 bez řádku vydrží soubor 35 dní', async () => {
  const t = priprav();
  stari(t);
  t.env.PRECHOD_TEST = 'nove';
  await t.posli(dotaz(crypto.randomUUID(), web, true));
  t.sql.db.exec('DELETE FROM podani');
  t.stav.now += 35 * DEN - 1;
  await t.davka();
  expect(t.bucket.keys('prilohy/')).toHaveLength(1);
  t.stav.now++;
  await t.davka();
  expect(t.bucket.keys('prilohy/')).toHaveLength(0);
});

function nastroj(t: Test, akce = 'porovnej', archiv?: string, zapis = false, log: string[] = []) {
  return prikaz([akce, '--web', 'test', '--adresar', '.', ...(archiv ? ['--archiv', archiv] : []), ...(zapis ? ['--zapis'] : [])],
    async () => cloudflare(t.env.BUCKET, t.sql as unknown as D1Database, 'test'), s => log.push(s));
}

it.each(['overeni', 'soubor', 'obracene', 'obe-neoverena'])('sloučení bez doD1 přes půlnoc a bez další pošty (%s)', async varianta => {
  const t = priprav(), id = crypto.randomUUID();
  const prvniD1 = varianta === 'obracene';
  t.env.PRECHOD_TEST = prvniD1 ? 'nove' : 'stare';
  t.stav.ts = varianta === 'obe-neoverena' ? 'invalid' : 'ok';
  await t.posli(dotaz(id, web, true));
  t.stav.now += 2000;
  t.env.PRECHOD_TEST = prvniD1 ? 'stare' : 'dvoji-nove';
  if (varianta !== 'soubor') t.stav.ts = 'invalid';
  const put = t.bucket.put.bind(t.bucket);
  t.bucket.put = async (k, ...args) => {
    if (k.startsWith('prilohy/')) throw Error('TEST-výpadek');
    return put(k, ...args);
  };
  expect((await t.posli(dotaz(id, web, true))).status).toBe(200);
  t.bucket.put = put;
  t.env.PRECHOD_TEST = 'dvoji-nove';
  const zpravy = t.zpravy().length;
  for (let i = 0; i < 3; i++) await t.davka();
  expect(await nastroj(t)).toBe(0);
  const stav = varianta === 'obe-neoverena' ? 'neovereno' : 'overeno';
  expect(t.sql.db.prepare('SELECT stav, prijato, odmitnute FROM podani').get()).toEqual({ stav, prijato: ted, odmitnute: '[]' });
  expect(t.sql.db.prepare('SELECT klic FROM prilohy').all()).toEqual([{ klic: t.bucket.keys('prilohy/')[0] }]);
  expect(t.zpravy()).toHaveLength(zpravy);
  expect(t.stav.gsVolani).toHaveLength(1);
  expect(t.zpravy().filter(m => m.attachments)).toHaveLength(stav === 'neovereno' ? 0 : 1);
});

it('import bez doD1 sloučí stejný otisk i při opakování, cizí otisk ponechá k řešení', async () => {
  const t = priprav(), id = crypto.randomUUID(), dir = await mkdtemp('./TEST-'), archiv = dir + '/archiv';
  try {
    t.env.PRECHOD_TEST = 'stare';
    await t.posli(dotaz(id, web, true));
    expect(await nastroj(t, 'export', archiv, true)).toBe(0);
    t.stav.now += 200;
    await t.davka();
    t.stav.ts = 'invalid';
    t.env.PRECHOD_TEST = 'nove';
    t.bucket.putMode = 'error';
    await t.posli(dotaz(id, web, true));
    t.bucket.putMode = 'ok';
    expect(await nastroj(t, 'import', archiv)).toBe(0);
    expect(t.sql.db.prepare('SELECT stav FROM podani').get()?.stav).toBe('neovereno');
    for (let i = 0; i < 2; i++) expect(await nastroj(t, 'import', archiv, true)).toBe(0);
    await t.davka();
    expect(await nastroj(t)).toBe(0);
    expect(t.zpravy()).toHaveLength(2);
    t.sql.db.exec("UPDATE podani SET otisk = 'TEST-kolize'");
    expect(await nastroj(t, 'import', archiv, true)).toBe(1);
    await t.davka();
    expect(await nastroj(t)).toBe(1);
    expect(t.sql.db.prepare('SELECT otisk FROM podani').get()?.otisk).toBe('TEST-kolize');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each(['dvoji-stare', 'dvoji-nove'])('krátké přerušení databáze v %s nehlásí, trvající výpadek jednou a pravdivě', async rezim => {
  const t = priprav(), spravci = () => t.email.sent.filter(m => m.to.includes('test-admin@example.com'));
  t.env.PRECHOD_TEST = rezim;
  await t.davka();
  // Jednotlivé neúspěšné běhy oddělené úspěšným. Takhle vznikly plané poplachy 17. a 18. 12. 2026.
  for (let i = 0; i < 6; i++) {
    t.sql.vypadek = i % 2 === 0;
    await t.davka();
    t.stav.now += 600_000;
  }
  expect(spravci()).toHaveLength(0);
  expect(t.bucket.keys('limity/test/d1-selhani')).toHaveLength(0);
  t.sql.vypadek = true;
  for (let i = 0; i < 5; i++) {
    await t.davka();
    expect(spravci()).toHaveLength(i < 2 ? 0 : 1);
    t.stav.now += 600_000;
  }
  const nouzove = /nouzových kopií bez příloh/;
  if (rezim === 'dvoji-stare') {
    expect(spravci()[0].text).toMatch(/Nic se neztrácí/);
    expect(spravci()[0].text).not.toMatch(nouzove);
    // Podání během výpadku má přílohu, e-mail odejde hned a kopie se po obnově doplní.
    expect((await t.posli(dotaz(undefined, web, true))).status).toBe(200);
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
    expect(t.zpravy().filter(m => m.to.includes(web.team))).toHaveLength(1);
  } else expect(spravci()[0].text).toMatch(nouzove);
  t.sql.vypadek = false;
  await t.davka();
  expect(t.bucket.keys('limity/test/d1-selhani')).toHaveLength(0);
  expect(t.sql.db.prepare('SELECT count(*) n FROM podani').get()!.n).toBe(rezim === 'dvoji-stare' ? 1 : 0);
  expect(t.zpravy().filter(m => m.to.includes(web.team))).toHaveLength(rezim === 'dvoji-stare' ? 1 : 0);
});

/** Přeruší spojení při n-tém volání D1. `po` znamená, že databáze zápis provedla a ztratila se jen odpověď. */
function prerus(sql: FakeD1, n: number, po: boolean) {
  let volani = 0;
  const s = async <T>(f: () => Promise<T>) => {
    if (++volani !== n) return f();
    if (po) await f();
    throw new Error('D1_ERROR: Network connection lost.');
  };
  const { prepare, batch } = FakeD1.prototype;
  const obal = (p: ReturnType<FakeD1['prepare']>): ReturnType<FakeD1['prepare']> => ({
    bind: (...a) => obal(p.bind(...a)), proved: () => p.proved(),
    run: () => s(() => p.run()), first: <T>() => s(() => p.first<T>()), all: <T>() => s(() => p.all<T>()),
  });
  sql.prepare = text => obal(prepare.call(sql, text));
  sql.batch = prikazy => s(() => batch.call(sql, prikazy));
  return { volani: () => volani, konec: () => { sql.prepare = prepare; sql.batch = batch; } };
}

it.each([['dvoji-stare', false], ['dvoji-stare', true], ['dvoji-nove', false], ['dvoji-nove', true]] as const)(
  'jedno přerušení spojení v libovolném kroku úlohy v %s (po zápisu: %s) nic nehlásí, neztratí ani nezdvojí', async (rezim, po) => {
    let kroku = 1;
    for (let n = 1; n <= kroku; n++) {
      const t = priprav(), id = crypto.randomUUID();
      t.env.PRECHOD_TEST = rezim;
      await t.davka();
      // Podání přijaté při výpadku D1 musí dohnat právě úloha, ve které se spojení přeruší.
      t.sql.vypadek = true;
      expect((await t.posli(dotaz(id))).status).toBe(200);
      t.sql.vypadek = false;
      t.email.sent = t.email.sent.filter(m => !m.to.includes('test-admin@example.com'));
      const p = prerus(t.sql, n, po);
      await t.davka();
      kroku = Math.max(kroku, p.volani());
      p.konec();
      expect(t.bucket.keys('limity/test/d1-selhani'), 'krok ' + n).toHaveLength(0);
      for (let i = 0; i < 4; i++) { t.stav.now += 600_000; await t.davka(); }
      expect(t.email.sent.filter(m => m.to.includes('test-admin@example.com')), 'krok ' + n).toHaveLength(0);
      expect(t.zpravy().filter(m => m.to.includes(web.team)), 'krok ' + n).toHaveLength(1);
      expect(t.sql.db.prepare('SELECT id FROM podani').all(), 'krok ' + n).toEqual([{ id }]);
      expect(t.bucket.keys('podani/').filter(k => k.endsWith(id + '.json')), 'krok ' + n).toHaveLength(1);
      expect(t.sql.db.prepare("SELECT count(*) n FROM ukoly WHERE stav != 'hotovo'").get()!.n, 'krok ' + n).toBe(0);
    }
    expect(kroku).toBeGreaterThan(8);
  });

it('místní porovnání rozliší chybějící metadata a rozdílný stav e-mailu', async () => {
  const dir = await mkdtemp('./TEST-'), id = crypto.randomUUID(), log: string[] = [];
  const klic = 'podani/test/' + den(ted) + '/' + id + '.json';
  const spust = (akce: string) => prikaz([akce, '--web', 'test', '--adresar', dir,
    ...(akce === 'porovnej' ? [] : ['--archiv', dir + '/archiv', '--zapis'])], mistni, s => log.push(s));
  try {
    for (const typ of ['r2', 'meta']) await mkdir(dir + '/' + typ + '/podani/test/' + den(ted), { recursive: true });
    await writeFile(dir + '/r2/' + klic, JSON.stringify({ id, web: 'test', formular: 'kontakt', stav: 'overeno',
      pole: { message: 'TEST-soukrome' } }));
    const meta = dir + '/meta/' + klic + '.json';
    await writeFile(meta, '{"email":"ne"}');
    expect(await spust('export')).toBe(0);
    expect(await spust('import')).toBe(0);
    await writeFile(meta, '{"email":"ano"}');
    expect(await spust('porovnej')).toBe(1);
    expect(log.join(' ')).toContain(id + ' lisi-se-email');
    await rm(meta);
    expect(await spust('porovnej')).toBe(1);
    expect(log.join(' ')).toContain(id + ' chybi-metadata-email');
    expect(log.join(' ')).not.toContain('TEST-soukrome');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('živá kopie do D1 hlásí změnu e-mailu jen informativně a stále kontroluje obsah', async () => {
  const t = priprav(), id = crypto.randomUUID(), log: string[] = [];
  t.env.PRECHOD_TEST = 'dvoji-stare';
  await t.posli(dotaz(id));
  const k = t.bucket.keys('podani/')[0], meta = t.bucket.data.get(k)!.customMetadata;
  expect(meta.doD1).toBe('ano');
  expect(t.sql.db.prepare('SELECT zdroj FROM podani').get()?.zdroj).toBe('import');
  meta.email = 'limit';
  expect(await nastroj(t, 'porovnej', undefined, false, log)).toBe(0);
  expect(log.join(' ')).toContain(id + ' info-email');
  meta.otisk = 'TEST-jiny';
  expect(await nastroj(t)).toBe(1);
});

it('u živého podání bez importní události nelze z náhradního ne odvodit rozdíl', async () => {
  const t = priprav(), id = crypto.randomUUID(), log: string[] = [];
  t.env.PRECHOD_TEST = 'dvoji-nove';
  await t.posli(dotaz(id));
  const k = t.bucket.keys('podani/')[0];
  expect(t.bucket.data.get(k)!.customMetadata.kopie).toBe('d1');
  t.bucket.data.get(k)!.customMetadata.email = 'ano';
  const u = cloudflare(t.env.BUCKET, t.sql as unknown as D1Database, 'test');
  expect(await prikaz(['porovnej', '--web', 'test', '--adresar', '.'],
    async () => ({ ...u, ziveKopie: false }), s => log.push(s))).toBe(0);
  expect(log.join(' ')).toContain(id + ' info-email');
});
