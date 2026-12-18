import { expect, it, vi } from 'vitest';
import { d1 } from '../src/uloziste/d1';
import { totoznost, znackaR2 } from '../src/uloziste/totoznost';
import { FakeD1, FakeR2, FakeEmail, GS_URL, GS_HMAC } from './fakes';
import { provozDatabaze } from '../src/beh/databaze';
import { stavD1 } from '../src/uloziste/stav-d1';
import { podpis } from '../src/beh/tabulka';
import { prectiVstup } from '../src/jadro/vstup';
import { pripravPodani } from '../src/jadro/podani';
import type { Env } from '../src/beh/env';
import { ted, vstup, web, zkouskyDatabaze } from './databaze';

async function vytvor(site = web, soubory = new FakeR2()) {
  const d = new FakeD1('migrations-web/0001_podani.sql');
  await totoznost(d as unknown as D1Database, site.id, znackaR2(soubory as unknown as R2Bucket, site.id));
  const sql = d.db;
  const db = d1(d as unknown as D1Database, soubory as unknown as R2Bucket, site);
  return {
    db, soubory, d, sql,
    pocetPriloh: () => soubory.keys('prilohy/').length,
    pocetKopii: (stav: 'ceka' | 'vadne') => soubory.keys('nouzove/test/' + stav + '/').length,
    chybaPriloh: (chyba: boolean) => { soubory.putMode = chyba ? 'error' : 'ok'; },
    async vadnaKopie() {
      soubory.pageSize = 1;
      await soubory.put('nouzove/test/ceka/000', '{TEST-chyba');
    },
    async obsadMista(stav: string, n: number) {
      const prefix = 'nouzove/test/mista/2026-12-16/' + stav + '/';
      for (let i = 0; i < n; i++) await soubory.put(prefix + i, 'TEST', { customMetadata: { id: 'TEST-' + i } });
    },
    async vypadek(kdy: 'pred' | 'behem' | 'konec') {
      d.vypadek = kdy === 'pred';
      if (kdy === 'behem') sql.exec("CREATE TRIGGER porucha BEFORE INSERT ON udalosti BEGIN SELECT RAISE(ABORT, 'TEST-výpadek'); END");
      if (kdy === 'konec') sql.exec('DROP TRIGGER IF EXISTS porucha');
    },
    async nastav(druh: string, pocet: number) {
      sql.prepare("INSERT INTO denni_limity VALUES ('2026-12-16', ?, ?)").run(druh, pocet);
    },
    async pocet(druh: string) {
      return Number(sql.prepare("SELECT pocet FROM denni_limity WHERE den = '2026-12-16' AND druh = ?").get(druh)?.pocet ?? 0);
    },
    async pocty() {
      return ['podani', 'prilohy', 'ukoly', 'denni_limity', 'udalosti'].map(x => Number(sql.prepare('SELECT count(*) n FROM ' + x).get()!.n));
    },
  };
}

zkouskyDatabaze('D1 nad SQLite', vytvor);

it('SQLite při chybě posledního příkazu vrátí i předchozí zápis', async () => {
  const d = new FakeD1();
  const p = d.prepare("INSERT INTO upozorneni (znacka, cas) VALUES ('TEST-1', '2026-12-16')");
  await expect(d.batch([p, p])).rejects.toThrow(/UNIQUE/);
  expect(d.db.prepare('SELECT * FROM upozorneni').all()).toHaveLength(0);
});

async function provoz(tabulkaZapnuta = true) {
  const t = await vytvor();
  let now = ted;
  const email = new FakeEmail(), tabulka: string[] = [], cekani: Promise<unknown>[] = [];
  const env = {
    EMAIL: email, BUCKET: t.soubory, ADMIN_TO: 'admin@example.com', MAIL_FROM: web.from,
    ...(tabulkaZapnuta ? { GS_TEST_URL: GS_URL, GS_TEST_HMAC: GS_HMAC } : {}),
  } as unknown as Env;
  const beh = provozDatabaze(t.db, web, env, async (_, init) => {
    const data = JSON.parse(String(init?.body)).data;
    tabulka.push(JSON.parse(data).id);
    return Response.json({ ok: tabulka.length > 1 });
  }, () => now, false, true, async () => {});
  const a = vstup();
  const posli = async (message = 'TEST-text') => {
    const req = new Request('https://example.com/s/test/kontakt', {
      method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: a.podani.id, pole: { ...a.podani.pole, message } }),
    });
    const v = await prectiVstup(req, [web]);
    if (v instanceof Response) throw Error('TEST-vstup');
    const p = await pripravPodani(v, async () => ({ ok: true, duvod: 'ok' }), () => now);
    return beh.prijmi(v, p, { waitUntil: p => { cekani.push(p); } });
  };
  return { ...t, beh, posli, email, tabulka, cekani, posun: (ms: number) => { now += ms; } };
}

it('odpověď počká na batch, dvojí odeslání ani kolize nepřidají úkoly', async () => {
  const t = await provoz();
  let pust!: () => void, zacal!: () => void;
  const zacatek = new Promise<void>(r => { zacal = r; });
  const brana = new Promise<void>(r => { pust = r; });
  const batch = t.d.batch.bind(t.d);
  t.d.batch = async prikazy => { zacal(); await brana; return batch(prikazy); };
  let hotovo = false;
  const odpoved = t.posli().then(r => { hotovo = true; return r; });
  await zacatek;
  await new Promise(r => setTimeout(r, 0));
  expect(hotovo).toBe(false);
  expect(t.cekani).toHaveLength(0);
  pust();
  const r = await odpoved;
  expect(r.status).toBe(200);
  expect(await (await t.posli()).json()).toEqual(await r.json());
  expect((await t.posli('TEST-jiné')).status).toBe(409);
  await Promise.all(t.cekani);
  expect(t.email.sent.map(m => m.subject).sort()).toEqual(['TEST-potvrzení', 'TEST-web: TEST-kontakt – test@example.com']);
  expect(t.tabulka).toHaveLength(1);
});

it('selhání obou e-mailů a Tabulky opraví cron bez nové rezervace', async () => {
  const t = await provoz();
  t.email.fail = true;
  expect((await t.posli()).status).toBe(200);
  await Promise.all(t.cekani);
  expect(t.email.sent).toHaveLength(0);
  expect(t.sql.prepare("SELECT pokusy FROM ukoly WHERE stav = 'ceka' AND pokusy = 1").all()).toHaveLength(3);
  t.email.fail = false;
  await t.beh.cron();
  expect(t.email.sent).toHaveLength(0);
  t.posun(600_000);
  await t.beh.cron();
  await t.beh.cron();
  expect(t.email.sent).toHaveLength(2);
  expect(t.email.sent.find(m => m.to[0] === web.team)?.html).toContain('TEST-text');
  expect(t.email.sent.find(m => m.subject === 'TEST-potvrzení')?.text).toContain('TEST-odstavec');
  expect(t.tabulka).toHaveLength(2);
  expect(await t.pocet('tym')).toBe(1);
  expect(await t.pocet('potvrzeni')).toBe(1);
  expect(t.sql.prepare("SELECT druh FROM ukoly WHERE stav = 'hotovo'").all()).toHaveLength(3);
});

it('výpadek obou úložišť vrátí 503 a nic neodešle', async () => {
  const t = await provoz();
  t.d.vypadek = t.soubory.vypadek = true;
  expect((await t.posli()).status).toBe(503);
  expect(t.cekani).toHaveLength(0);
});

it('stav ověří čas, podpis i URL a souběžné přehrání odmítne i v další instanci', async () => {
  const t = await vytvor();
  const url = 'https://example.com/stav/test', klic = 'TEST-' + crypto.randomUUID();
  t.soubory.pageSize = 1;
  for (const k of ['ceka/TEST-1', 'ceka/TEST-2', 'vadne/TEST-3']) await t.soubory.put('nouzove/test/' + k, 'TEST');
  await t.soubory.put('nouzove/test/ceka/TEST-prazdne', '');
  await t.soubory.put('nouzove/test-2/vadne/TEST-4', 'TEST');
  const a = vstup();
  await t.db.prijmi(a);
  await t.db.odbav(ted, async druh => {
    if (druh === 'tym') throw Error('TEST-osobní údaj');
    return true;
  });
  const dotaz = async (cas = ted) => {
    const nonce = crypto.randomUUID(), stamp = String(cas / 1000);
    const mac = await podpis(['GET', url, stamp, nonce].join('\n'), klic);
    return { 'X-Cas': stamp, 'X-Nonce': nonce, 'X-Podpis': mac };
  };
  const nacti = (headers: Record<string, string>, adresa = url) =>
    stavD1(t.d as unknown as D1Database, new Request(adresa, { headers }), web.id, klic, '4.0.0-a', ted + 2000,
      t.soubory as unknown as R2Bucket);
  const h = await dotaz();
  const cizi = url + '-2', nonce = crypto.randomUUID();
  const mac = await podpis(['GET', cizi, h['X-Cas'], nonce].join('\n'), klic);
  const odpoved = await stavD1(t.d as unknown as D1Database, new Request(cizi, {
    headers: { ...h, 'X-Nonce': nonce, 'X-Podpis': mac },
  }), 'test-2', klic, 'TEST-verze', ted, t.soubory as unknown as R2Bucket);
  expect(odpoved.status).toBe(404);
  expect(t.sql.prepare('SELECT * FROM podpisy').all()).toHaveLength(0);
  for (const r of [await nacti({}), await nacti(await dotaz(ted - 600_000)), await nacti(await dotaz(ted + 600_000)),
    await nacti(h, url + '?x=1'), await nacti({ ...h, 'X-Podpis': 'a'.repeat(64) })]) expect(r.status).toBe(404);
  const odpovedi = await Promise.all([nacti(h), nacti(h)]);
  expect(odpovedi.map(r => r.status).sort()).toEqual([200, 404]);
  const r = odpovedi.find(r => r.status === 200)!;
  expect(r.headers.get('Cache-Control')).toBe('no-store');
  expect(await r.json()).toEqual({
    verze: '4.0.0-a', podani: 1, neovereno: 0, prilohy: 0, ceka: 1, odlozeno: 0, hotovo: 2,
    nouzove: 2, vadne: 1, nejstarsi_ms: 2000, posledni_chyba: { cas: ted, kod: 'chyba-tym' },
  });
  expect((await nacti(h)).status).toBe(404);
  t.soubory.vypadek = true;
  const bezR2 = await nacti(await dotaz());
  expect(bezR2.status).toBe(200);
  expect(await bezR2.json()).toMatchObject({ podani: 1, nouzove: null, vadne: null });
});

it('nedostupná uložená příloha neoznačí týmový úkol jako hotový', async () => {
  const t = await provoz();
  const a = vstup('overeno', ted, true);
  await t.db.prijmi({ ...a, ukoly: ['tym'] });
  const get = t.soubory.get.bind(t.soubory);
  t.soubory.get = async k => k.startsWith('prilohy/') ? null : get(k);
  await t.beh.cron();
  expect(t.email.sent).toHaveLength(0);
  t.soubory.get = get;
  t.posun(600_000);
  await t.beh.cron();
  expect(t.email.sent[0].attachments?.[0].filename).toBe('TEST-soubor.pdf');
});

it.each(['chybí', 'chyba čtení'])('poslední pokus pošle text i bez přílohy (%s)', async chyba => {
  const t = await provoz(false);
  await t.db.prijmi({ ...vstup('overeno', ted, true), ukoly: ['tym'] });
  if (chyba === 'chybí') await t.soubory.delete(t.soubory.keys('prilohy/'));
  else t.soubory.get = async () => { throw Error('TEST-čtení'); };
  for (const minut of [0, 10, 20, 40, 80, 180, 360, 720, 1440]) {
    expect(t.email.sent.filter(m => m.to.includes(web.team))).toHaveLength(0);
    t.posun(minut * 60_000);
    await t.beh.cron();
  }
  const zprava = t.email.sent.find(m => m.to.includes(web.team));
  expect(zprava).toBeDefined();
  expect(zprava?.text).toContain('TEST-text');
  expect(zprava?.attachments).toBeUndefined();
  for (const telo of [zprava?.text, zprava?.html]) {
    expect(telo).toContain('TEST-soubor.pdf');
    expect(telo).toMatch(/chybí|nepodařilo.*načíst/);
    expect(telo).not.toContain('neověřil Turnstile');
  }
  expect(t.sql.prepare('SELECT stav, pokusy FROM ukoly').get()).toEqual({ stav: 'hotovo', pokusy: 9 });
});

it('zavěšené čtení přílohy nechá při posledním pokusu čas na odeslání textu', async () => {
  const t = await provoz(false);
  await t.db.prijmi({ ...vstup('overeno', ted, true), ukoly: ['tym'] });
  t.sql.exec('UPDATE ukoly SET pokusy = 8');
  t.soubory.get = async () => new Promise<never>(() => {});
  vi.useFakeTimers();
  try {
    const beh = t.beh.cron();
    await vi.advanceTimersByTimeAsync(30_000);
    await beh;
    expect(t.email.sent.find(m => m.to.includes(web.team))?.text).toContain('TEST-text');
  } finally {
    vi.useRealTimers();
  }
});

it('devět pádů po zabrání vyčerpá pokusy, poslední zabrání platí celé tři minuty', async () => {
  const t = await vytvor(), a = vstup();
  await t.db.prijmi({ ...a, ukoly: ['tym'] });
  const pad = async () => { t.d.vypadek = true; return true; };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (let i = 0; i < 9; i++) {
      const beh = expect(t.db.odbav(ted + i * 180_000, pad, i ? undefined : a.podani.id)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(2000);
      await beh;
      t.d.vypadek = false;
      expect(t.sql.prepare('SELECT pokusy FROM ukoly').get()?.pokusy).toBe(i + 1);
    }
  } finally {
    vi.useRealTimers();
  }
  const proved = vi.fn(async () => true);
  await t.db.odbav(ted + 9 * 180_000 - 1, proved);
  expect(t.sql.prepare('SELECT stav FROM ukoly').get()?.stav).toBe('ceka');
  await t.db.odbav(ted + 9 * 180_000, proved);
  expect(proved).not.toHaveBeenCalled();
  expect(t.sql.prepare('SELECT stav, pokusy, zabrano FROM ukoly').get()).toEqual({ stav: 'odlozeno', pokusy: 9, zabrano: null });
});

it('povýšení při zabrání spustí hned nový první pokus s přílohou, starý jej nepřepíše', async () => {
  const t = await vytvor(), a = { ...vstup('neovereno', ted, true), ukoly: ['tym'] as const };
  await t.db.prijmi(a);
  let zabrano;
  await t.db.odbav(ted, async () => {
    zabrano = t.sql.prepare('SELECT pokusy FROM ukoly').get()?.pokusy;
    await t.db.prijmi({ ...a, podani: { ...a.podani, stav: 'overeno' } });
    await t.db.odbav(ted, async (_, p) => p.stav === 'overeno' && !!p.prilohy?.length, a.podani.id);
    return false;
  }, a.podani.id);
  expect(zabrano).toBe(1);
  expect(t.sql.prepare('SELECT stav, pokusy FROM ukoly').get()).toEqual({ stav: 'hotovo', pokusy: 1 });
  expect(await t.pocet('tym')).toBe(2);
});

it('ztracená odpověď po commitu nesmaže přílohu a obnova nepřidá druhý úkol', async () => {
  const t = await vytvor();
  const batch = t.d.batch.bind(t.d);
  t.d.batch = async prikazy => {
    await batch(prikazy);
    t.d.batch = batch;
    throw Error('TEST-ztracená odpověď');
  };
  expect(await t.db.prijmi(vstup('overeno', ted, true))).toMatchObject({ druh: 'nove', ukoly: [] });
  await t.db.obnov();
  expect((await t.pocty()).slice(0, 3)).toEqual([1, 1, 3]);
  expect(t.soubory.keys('prilohy/')).toHaveLength(1);
});

it('různá připojení mají nezávislá ID, přílohy, fronty a limity', async () => {
  const t = await vytvor(), a = vstup();
  const web2 = { ...web, id: 'test-2' };
  const jiny = await vytvor(web2, t.soubory), db = jiny.db;
  await expect(db.prijmi(a)).rejects.toThrow('jiny-web');
  await t.nastav('tym', 200);
  expect(await t.db.prijmi(a)).toMatchObject({ druh: 'nove', ukoly: ['potvrzeni', 'tabulka'] });
  expect(await db.prijmi({ ...a, podani: { ...a.podani, web: web2.id } })).toMatchObject({ druh: 'nove', ukoly: ['tym', 'potvrzeni', 'tabulka'] });
  expect(await jiny.pocet('tym')).toBe(1);
});

it('obnova bez nastavené Tabulky nezakládá nedoručitelný úkol', async () => {
  const t = await provoz(false);
  t.d.vypadek = true;
  expect((await t.posli()).status).toBe(200);
  t.d.vypadek = false;
  await t.beh.cron();
  expect(t.sql.prepare('SELECT druh, stav FROM ukoly').all()).toEqual([{ druh: 'tym', stav: 'hotovo' }]);
  expect(t.email.sent.find(m => m.to.includes(web.team))?.subject).toBe('[Neověřeno] TEST-web: TEST-kontakt – test@example.com');
});

it('výpadek hlásí už příjem, vadné kopie i výpadek hlásí cron nezávisle jednou za pražský den', async () => {
  const t = await provoz(false);
  t.d.vypadek = true;
  await t.soubory.put('nouzove/test/vadne/TEST-1', 'TEST-tajné');
  expect((await t.posli()).status).toBe(200);
  await Promise.all(t.cekani);
  expect(t.email.sent).toHaveLength(1);
  expect(t.email.sent[0].subject).toMatch(/databáz/i);
  // Výpadek trvá od předchozího dne, úloha ho proto hlásí hned.
  await t.soubory.put('limity/test/d1-selhani', '', { customMetadata: { od: String(ted - 3_600_000) } });
  for (const pocet of [2, 4]) {
    await Promise.all([t.beh.cron(), t.beh.cron()]);
    expect(t.email.sent).toHaveLength(pocet);
    expect(t.email.sent.filter(m => /vadn/i.test(m.subject))).toHaveLength(pocet / 2);
    for (const m of t.email.sent) {
      expect(m.to).toEqual(['admin@example.com']);
      expect(m.subject).toContain(web.title);
      expect(m.text).not.toMatch(/TEST-tajné|TEST-text|test@example.com/);
    }
    t.posun(2000);
  }
});

it.each(['ukoly', 'denni_limity', 'udalosti'])('při výpadku zápisu do %s hlásí cron databázi a nic neodloží', async tabulka => {
  const t = await provoz(false);
  t.d.vypadek = true;
  await t.db.prijmi(vstup());
  t.d.vypadek = false;
  t.sql.exec(`CREATE TRIGGER porucha BEFORE INSERT ON ${tabulka} BEGIN SELECT RAISE(ABORT, 'TEST-výpadek'); END`);
  await t.beh.cron();
  expect(t.email.sent).toHaveLength(0);
  t.posun(20 * 60_000);
  for (let i = 0; i < 3; i++) await t.beh.cron();
  expect(t.pocetKopii('ceka')).toBe(1);
  expect(t.pocetKopii('vadne')).toBe(0);
  expect(t.email.sent).toHaveLength(1);
  expect(t.email.sent[0].subject).toMatch(/databáz/i);
});

it('i když D1 neodpoví, cron nahlásí výpadek i vadné kopie', async () => {
  const t = await provoz();
  await t.soubory.put('nouzove/test/vadne/TEST-1', 'TEST');
  await t.soubory.put('limity/test/d1-selhani', '', { customMetadata: { od: String(ted - 20 * 60_000) } });
  t.d.batch = async () => new Promise<never>(() => {});
  vi.useFakeTimers();
  try {
    const beh = t.beh.cron();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.email.sent).toHaveLength(2);
    await beh;
  } finally {
    vi.useRealTimers();
  }
});

it('cron upozorní na nově odloženou kopii i při funkční databázi, po chybě pošty zkusí znovu', async () => {
  const t = await provoz();
  await t.vadnaKopie();
  t.email.fail = true;
  await t.beh.cron();
  t.email.fail = false;
  await t.beh.cron();
  await t.beh.cron();
  expect(t.email.sent).toHaveLength(1);
  expect(t.email.sent[0].subject).toMatch(/vadn/i);
});

it('upozornění na odložené úkoly uvede web a skutečný počet', async () => {
  const t = await provoz();
  await t.db.prijmi(vstup());
  t.sql.exec("UPDATE ukoly SET stav = 'odlozeno'");
  await t.beh.cron();
  expect(t.email.sent).toHaveLength(1);
  expect(t.email.sent[0].subject).toContain(web.title);
  expect(t.email.sent[0].text).toMatch(/\b3\b/);
});

it.each([
  ['2026-03-28T23:00:00Z', '2026-03-29T22:00:00Z', '2026-03-30T05:00:00Z'],
  ['2026-10-24T22:00:00Z', '2026-10-25T23:00:00Z', '2026-10-26T06:00:00Z'],
])('ranní souhrn jen s počty za pražský den od %s, včetně změny času', async (od, doKdy, rano) => {
  const t = await provoz(false);
  const zacatek = Date.parse(od), konec = Date.parse(doKdy);
  for (const cas of [zacatek - 1, zacatek, konec]) {
    const a = vstup('overeno', cas);
    a.podani.pole.name = 'TEST-jméno';
    await t.db.prijmi({ ...a, ukoly: ['tym'] });
  }
  t.sql.exec("UPDATE denni_limity SET pocet = 200 WHERE druh = 'tym'");
  await t.db.prijmi({ ...vstup('neovereno', konec - 1), ukoly: ['tym'] });
  t.sql.prepare("UPDATE ukoly SET stav = 'odlozeno' WHERE vytvoreno < ?").run(zacatek);
  t.sql.prepare('UPDATE ukoly SET dalsi_pokus = ?').run(Date.parse(rano) + 3_600_000);
  t.d.vypadek = true;
  await t.db.prijmi(vstup('neovereno', zacatek + 1));
  t.d.vypadek = false;
  t.posun(Date.parse(rano) - ted - 60_000);
  const souhrny = () => t.email.sent.filter(m => /souhrn/i.test(m.subject));
  await t.beh.cron();
  expect(souhrny()).toHaveLength(0);
  t.posun(60_000);
  await Promise.all([t.beh.cron(), t.beh.cron()]);
  t.posun(600_000);
  await t.beh.cron();
  expect(souhrny()).toHaveLength(1);
  const [m] = souhrny();
  expect(m.to).toEqual(['admin@example.com']);
  expect(m.subject).toContain(web.title);
  expect(m.subject).toContain(doKdy.slice(0, 10));
  expect(m.text).toMatch(/přijatých podání 3/i);
  expect(m.text).toMatch(/neověřených 2/i);
  expect(m.text).toMatch(/bez e-mailu kvůli limitu 2/i);
  expect(m.text).toMatch(/čekajících úkolů 2/i);
  expect(m.text).toMatch(/odložených úkolů 1/i);
  expect(m.text).toMatch(/z nouzových kopií 1/i);
  expect(m.text).toMatch(/čekajících nouzových kopií 0/i);
  expect([m.subject, m.text, m.html].join(' ')).not.toMatch(/TEST-jméno|TEST-text|example.com|TEST-kontakt|https:|@/);
});

it('při neúspěšném zápisu druhé přílohy nezůstane první soubor bez záznamu', async () => {
  const t = await vytvor(), a = vstup('overeno', ted, true);
  a.soubory.push(...vstup('overeno', ted, true).soubory);
  const put = t.soubory.put.bind(t.soubory);
  t.soubory.put = async (k, data, opts) => {
    if (k.includes('/2-')) throw Error('TEST-výpadek');
    return put(k, data, opts);
  };
  expect(await t.db.prijmi(a)).toMatchObject({ druh: 'nove', odmitnute: [{ duvod: 'uloziste' }, { duvod: 'uloziste' }] });
  expect(t.soubory.keys('prilohy/')).toHaveLength(0);
  expect(t.sql.prepare("SELECT co FROM udalosti WHERE co = 'chyba-prilohy'").all()).toHaveLength(1);
});

it('zavěšené odesílání nepřipraví další úkol o celý běh cronu', async () => {
  const t = await vytvor();
  await t.db.prijmi({ ...vstup(), ukoly: ['tym', 'tabulka'] });
  vi.useFakeTimers();
  try {
    const pokusy: string[] = [];
    const beh = t.db.odbav(ted, async druh => {
      pokusy.push(druh);
      return druh === 'tym' ? new Promise<boolean>(() => {}) : true;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pokusy).toEqual(['tym', 'tabulka']);
    await beh;
    expect(t.sql.prepare("SELECT druh FROM ukoly WHERE stav = 'ceka'").all()).toEqual([{ druh: 'tym' }]);
  } finally {
    vi.useRealTimers();
  }
});

it('při neúspěšném zápisu nouzového textu se uvolní poslední místo', async () => {
  const t = await vytvor();
  await t.obsadMista('neovereno', 199);
  t.d.vypadek = true;
  const put = t.soubory.put.bind(t.soubory);
  t.soubory.put = async (k, data, opts) => {
    if (k.includes('/ceka/')) throw Error('TEST-výpadek');
    return put(k, data, opts);
  };
  await expect(t.db.prijmi(vstup('neovereno'))).rejects.toThrow();
  t.soubory.put = put;
  expect((await t.db.prijmi(vstup('neovereno'))).druh).toBe('nove');
});

it('chyba jediného zápisu nezastaví dávku a třetí neúspěch přesune jen vadnou kopii', async () => {
  const t = await vytvor();
  await t.vypadek('pred');
  for (const id of ['TEST-a', 'TEST-b']) {
    const a = vstup();
    a.podani.id = id;
    await t.db.prijmi(a);
  }
  await t.vypadek('konec');
  t.sql.exec(`CREATE TRIGGER porucha BEFORE INSERT ON podani WHEN NEW.id = 'TEST-a'
    BEGIN SELECT RAISE(ABORT, 'TEST-chyba záznamu'); END`);
  await t.db.obnov();
  expect(t.sql.prepare('SELECT id FROM podani').all()).toEqual([{ id: 'TEST-b' }]);
  await t.db.obnov();
  expect(t.pocetKopii('ceka')).toBe(1);
  expect(t.pocetKopii('vadne')).toBe(0);
  await t.db.obnov();
  expect(t.pocetKopii('ceka')).toBe(0);
  expect(t.pocetKopii('vadne')).toBe(1);
  expect(t.soubory.json(t.soubory.keys('nouzove/test/vadne/')[0]).podani.id).toBe('TEST-a');
});

it.each(['pred', 'behem'] as const)('výpadek %s zápisem po více bězích neodloží ani jednu kopii', async kdy => {
  const t = await vytvor();
  await t.vypadek(kdy);
  await t.db.prijmi(vstup());
  await t.vadnaKopie();
  for (let i = 0; i < 5; i++) await t.db.obnov().catch(() => {});
  expect(t.pocetKopii('vadne')).toBe(0);
  expect(t.pocetKopii('ceka')).toBe(2);
  await t.vypadek('konec');
  await t.db.obnov();
  expect(t.pocetKopii('vadne')).toBe(1);
  expect(t.pocetKopii('ceka')).toBe(0);
  expect((await t.pocty())[0]).toBe(1);
});

it('chyba úklidu příloh po úspěšné obnově nezmění platnou kopii ve vadnou', async () => {
  const t = await vytvor();
  await t.vypadek('behem');
  await t.db.prijmi(vstup('overeno', ted, true));
  await t.vypadek('konec');
  const smaz = t.soubory.delete.bind(t.soubory);
  t.soubory.delete = async k => {
    if (Array.isArray(k)) throw Error('TEST-úklid');
    return smaz(k);
  };
  for (let i = 0; i < 4; i++) await t.db.obnov();
  expect(t.pocetKopii('vadne')).toBe(0);
  expect((await t.pocty())[0]).toBe(1);
  t.soubory.delete = smaz;
  await t.db.obnov();
  expect(t.pocetKopii('ceka')).toBe(0);
  expect(t.pocetPriloh()).toBe(0);
});

it('dvacet nesmazatelných zbytků neblokuje další dávku', async () => {
  const t = await vytvor(), a = vstup();
  a.podani.id = 'TEST-z';
  t.d.vypadek = true;
  await t.db.prijmi(a);
  t.d.vypadek = false;
  for (let i = 0; i < 20; i++) await t.soubory.put('nouzove/test/ceka/TEST-' + i, '');
  t.soubory.delete = async () => { throw Error('TEST-mazání'); };
  await t.db.obnov();
  await t.db.obnov();
  expect((await t.pocty())[0]).toBe(1);
  expect(t.pocetKopii('vadne')).toBe(0);
});

it('chyba čtení jedné kopie nezastaví obnovu další', async () => {
  const t = await vytvor();
  await t.vypadek('pred');
  await t.db.prijmi(vstup());
  await t.vadnaKopie();
  await t.vypadek('konec');
  const get = t.soubory.get.bind(t.soubory);
  t.soubory.get = async k => {
    if (k.endsWith('/000')) throw Error('TEST-čtení');
    return get(k);
  };
  await t.db.obnov();
  expect((await t.pocty())[0]).toBe(1);
  expect(t.pocetKopii('ceka')).toBe(1);
});

it('trvale nečitelnou kopii ohlásí přes vadne/ a po návratu čtení obnoví originál', async () => {
  const t = await vytvor();
  t.d.vypadek = true;
  await t.db.prijmi(vstup());
  t.d.vypadek = false;
  const get = t.soubory.get.bind(t.soubory);
  t.soubory.get = async k => {
    if (k.includes('/ceka/')) throw Error('TEST-čtení');
    return get(k);
  };
  for (let i = 0; i < 4; i++) await t.db.obnov();
  expect(t.pocetKopii('vadne')).toBe(1);
  expect(t.pocetKopii('ceka')).toBe(1);
  t.soubory.get = get;
  await t.db.obnov();
  expect((await t.pocty())[0]).toBe(1);
  expect(t.pocetKopii('ceka')).toBe(0);
  expect(t.pocetKopii('vadne')).toBe(0);
});

it.each([false, true])('po chybě mazání zbytek zmizí bez falešné vady, opakování ID %s', async znovu => {
  const t = await vytvor(), a = vstup();
  t.d.vypadek = true;
  await t.db.prijmi(a);
  t.d.vypadek = false;
  const smaz = t.soubory.delete.bind(t.soubory);
  t.soubory.delete = async () => { throw Error('TEST-mazání'); };
  await t.db.obnov().catch(() => {});
  expect(t.pocetKopii('ceka')).toBe(1);
  t.soubory.delete = smaz;
  if (znovu) {
    t.d.vypadek = true;
    expect((await t.db.prijmi(a)).druh).toBe('nove');
    expect((await t.db.prijmi(a)).druh).toBe('duplicita');
    t.d.vypadek = false;
  }
  await t.db.obnov();
  expect(t.pocetKopii('vadne')).toBe(0);
  expect(t.pocetKopii('ceka')).toBe(0);
  expect((await t.pocty())[0]).toBe(1);
});

it('retence při nedostupnosti souborů neztratí klíče potřebné na příští pokus', async () => {
  const t = await vytvor(), konec = ted + 1095 * 86_400_000;
  await t.db.prijmi(vstup('overeno', ted, true));
  t.soubory.vypadek = true;
  await expect(t.db.uklid(konec)).rejects.toThrow();
  expect((await t.pocty()).slice(0, 3)).toEqual([1, 1, 3]);
  t.soubory.vypadek = false;
  await t.db.uklid(konec);
  expect(t.pocetPriloh()).toBe(0);
  expect(await t.pocty()).toEqual([0, 0, 0, 0, 0]);
});
