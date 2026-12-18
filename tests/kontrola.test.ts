import { expect, it, vi } from 'vitest';
import { sites } from '../priklad';
import { type Podani } from '../src/mail';
import { potvrzeniNavstevnikovi, znackaPotvrzeni } from '../src/potvrzeni';
import { dohnatTabulky, zapisTabulky, znacka } from '../src/tabulka';
import { dokoncitEmail, obnova } from '../src/zaloha';
import { handle } from '../src/beh/worker';
import { ID, naplnit, podani, prostredi } from './fakes';

const den = '2026-11-28';
const site = sites.find((s) => s.id === 'skola')!;
const formular = site.forms.prohlidka;
const zaznam = (email = 'test@example.com'): Podani => ({
  id: ID(), web: site.id, formular: 'prohlidka', prijato_utc: '2026-11-28T10:00:00.000Z', prijato_praha: '2026-11-28 11:00:00',
  stav: 'overeno', turnstile: 'overeno', stranka: 'https://example.com/TEST', pole: { jmeno: 'TEST-rodič', email, souhlas: 'ano' },
});

it('souběžná potvrzení respektují dvě zprávy na adresu i při různé velikosti písmen', async () => {
  const t = prostredi();
  await Promise.all(['test', 'TEST', 'Test'].map((jmeno) =>
    potvrzeniNavstevnikovi(t.env, site, formular, zaznam(jmeno + '@example.com'), den)));
  expect(t.email.sent).toHaveLength(2);
});

it('ze 99 potvrzení včetně starších značek zbývá při souběhu jediné místo a jedno upozornění', async () => {
  const t = prostredi();
  for (let i = 0; i < 99; i++) await t.bucket.put(znackaPotvrzeni(site.id, den, ID()), '', { customMetadata: { stav: 'ano' } });
  await Promise.all([1, 2, 3].map((i) =>
    potvrzeniNavstevnikovi(t.env, site, formular, zaznam(`test${i}@example.com`), den)));
  expect(t.email.sent).toHaveLength(2);
  expect(t.email.sent.filter((m) => /^test[123]@example\.com$/.test(m.to[0]))).toHaveLength(1);
  expect(t.email.sent.filter((m) => m.to[0] === t.env.ADMIN_TO)).toHaveLength(1);
});

it.each(['živý příjem', 'cron'])('poslední místo v Tabulce sdílí nový zápis a %s', async (druhy) => {
  const t = prostredi({ tabulka: true });
  for (let i = 0; i < 199; i++) await t.bucket.put(znacka(site.id, den, ID()), '', { customMetadata: { stav: 'ano' } });
  const a = zaznam(), b = zaznam();
  await t.bucket.put(`podani/skola/${den}/${b.id}.json`, JSON.stringify(b), { customMetadata: { cas: b.prijato_utc, stav: b.stav } });
  const zapis = (p: Podani) => zapisTabulky(t.env, t.fetch, site, p, den, t.stav.now);
  await Promise.all([zapis(a), druhy === 'cron' ? dohnatTabulky(t.env, [site], t.stav.now + 600_000, t.fetch) : zapis(b)]);
  expect(t.stav.gsVolani).toHaveLength(1);
  expect([a, b].map((p) => t.bucket.data.get(znacka(site.id, den, p.id))?.customMetadata.stav).sort()).toEqual(['ano', 'strop']);
});

it('souběžná neověřená podání neprojdou přes tisíc záznamů', async () => {
  const t = prostredi();
  naplnit(t.bucket, `podani/priklad/${den}/`, 999, { stav: 'neovereno', email: 'limit' });
  const res = await Promise.all([1, 2, 3].map(() => t.posli(podani({ turnstile: '' }))));
  expect(res.map((r) => r.status).sort()).toEqual([200, 503, 503]);
  expect(t.bucket.keys('podani/')).toHaveLength(1000);
  expect((await t.posli(podani())).status).toBe(200);
});

it('souběžné opakování jednoho ID nezabere místo jinému neověřenému podání', async () => {
  const t = prostredi();
  naplnit(t.bucket, `podani/priklad/${den}/`, 998, { stav: 'neovereno', email: 'limit' });
  const id = ID();
  const res = await Promise.all([1, 2].map(() => t.posli(podani({ id, turnstile: '' }))));
  expect(res.map((r) => r.status)).toEqual([200, 200]);
  expect((await t.posli(podani({ turnstile: '' }))).status).toBe(200);
  expect(t.bucket.keys('podani/')).toHaveLength(1000);
});

it('opakování po půlnoci při výpadku R2 nezpůsobí po obnově druhý e-mail', async () => {
  const t = prostredi({ zaloha: true, now: Date.parse('2026-11-28T22:59:00Z') });
  const id = ID();
  expect((await t.posli(podani({ id }))).status).toBe(200);
  t.stav.now += 120_000;
  t.bucket.vypadek = true;
  expect((await t.posli(podani({ id }))).status).toBe(200);
  t.bucket.vypadek = false;
  await obnova(t.env, sites, t.stav.now + 600_000);
  expect(t.email.sent.filter((m) => !m.subject.startsWith('Brána:'))).toHaveLength(1);
  expect(t.bucket.keys('podani/')).toHaveLength(1);
  expect(t.d1.radky()[0].stav).toBe('obnoveno');
});

it.each(['příjem', 'obnova D1'])('přes půlnoc odejde jediná zpráva, i když se zápisy překryjí – %s', async (cesta) => {
  const t = prostredi({ zaloha: true, now: Date.parse('2026-11-28T22:59:59Z') });
  const id = ID();
  if (cesta === 'obnova D1') {
    t.bucket.vypadek = true;
    expect((await t.posli(podani({ id }))).status).toBe(200);
    t.bucket.vypadek = false;
  }
  // Obě kontroly duplicity proběhnou před prvním zápisem podání.
  const put = t.bucket.put.bind(t.bucket);
  let opakovani: Response | undefined;
  t.bucket.put = async (key, body, opts) => {
    if (key === `podani/priklad/${den}/${id}.json`) {
      t.bucket.put = put;
      t.stav.now += 2000;
      opakovani = await t.posli(podani({ id }));
    }
    return put(key, body, opts);
  };
  if (cesta === 'obnova D1') await obnova(t.env, sites, t.stav.now + 600_000);
  else expect((await t.posli(podani({ id }))).status).toBe(200);
  expect(opakovani?.status).toBe(200);
  await obnova(t.env, sites, t.stav.now + 1_200_000);
  expect(t.email.sent.filter((m) => !m.subject.startsWith('Brána:'))).toHaveLength(1);
});

it.each([[200, 'false'], [503, true]] as const)('Turnstile HTTP %i se success=%s nestačí pro potvrzení', async (status, success) => {
  const t = prostredi();
  const cekani: Promise<unknown>[] = [];
  const req = podani({ web: site.id, form: 'prohlidka', origin: 'https://' + site.hosts[0], pole: zaznam().pole });
  const res = await handle(req, t.env, { waitUntil: (p) => { cekani.push(p); } }, {
    sites, now: () => t.stav.now, fetch: async () => Response.json({ success, hostname: site.hosts[0] }, { status }),
  });
  await Promise.all(cekani);
  expect(res.status).toBe(200);
  expect(t.email.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/^\[Neověřeno\]/)]);
});

it.each(['cron', 'živý příjem'])('při ETagu podle těla dokončí poštu jen jeden z více pokusů – %s', async (cesta) => {
  const t = prostredi();
  const id = ID();
  const klic = `podani/priklad/${den}/${id}.json`;
  const put = t.bucket.put.bind(t.bucket);
  t.bucket.put = async (key, body, opts) => {
    const puvodni = t.bucket.data.get(key);
    const r = await put(key, body, opts);
    if (r && puvodni && puvodni.body === body) t.bucket.data.get(key)!.etag = puvodni.etag;
    return r && t.bucket.obj(key);
  };
  if (cesta === 'cron') {
    await t.bucket.put(klic, JSON.stringify({ ...zaznam(), id, web: 'priklad', formular: 'contact' }), { customMetadata: { email: 'ceka' } });
    await Promise.all([1, 2, 3].map(() => dokoncitEmail(t.env, sites, klic)));
  } else {
    // Cron už má staré tělo, ale zapisuje až po závěrečném zápisu živého příjmu.
    const zapis = t.bucket.put.bind(t.bucket);
    let dokonceni: Promise<unknown> | undefined;
    t.bucket.put = async (key, body, opts) => {
      if (key === klic && t.bucket.data.has(key) && !dokonceni) dokonceni = dokoncitEmail(t.env, sites, klic);
      return zapis(key, body, opts);
    };
    expect((await t.posli(podani({ id }))).status).toBe(200);
    await dokonceni;
  }
  expect(t.email.sent).toHaveLength(1);
});

it('název vlastnosti prototypu v hodnotě volby nezastaví e-mail týmu', async () => {
  const t = prostredi();
  t.stav.tsHost = site.hosts[0];
  const pole = { ...zaznam().pole, dite: 'TEST-dítě', dochazka: 'constructor' };
  const res = await t.posli(podani({ web: site.id, form: 'prihlaska', origin: 'https://' + site.hosts[0], pole }));
  expect(res.status).toBe(200);
  expect(t.email.tymu[0].html).toContain('constructor');
});

it('parametry a fragment stránky s osobními údaji nejdou do pošty ani do Tabulky', async () => {
  const t = prostredi({ tabulka: true });
  t.stav.tsHost = site.hosts[0];
  const req = podani({ web: site.id, form: 'prohlidka', origin: 'https://' + site.hosts[0], pole: zaznam().pole });
  const stranka = 'https://example.com/TEST?kontakt=TEST-adresa@example.com#TEST-soukrome';
  const body = JSON.stringify({ ...await req.json() as object, stranka });
  expect((await t.posli(new Request(req.url, { method: 'POST', headers: req.headers, body }))).status).toBe(200);
  expect(JSON.parse(t.stav.gsVolani[0].data).stranka).toBe('https://' + site.hosts[0] + '/TEST');
  expect(t.email.tymu[0].text).toContain('https://' + site.hosts[0] + '/TEST');
  expect(JSON.stringify(t.email.sent)).not.toMatch(/TEST-adresa|TEST-soukrome/);
});

it('chyba při čtení poškozené zálohy nekopíruje text podání do logu ani do diagnostiky', async () => {
  const t = prostredi({ zaloha: true });
  t.bucket.vypadek = true;
  await t.posli(podani());
  t.bucket.vypadek = false;
  t.d1.db.prepare('UPDATE zaloha SET telo = ?').run('TEST-osobni@example.com');
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await obnova(t.env, sites, t.stav.now);
    const [radek] = t.d1.radky();
    expect(radek.pokusy).toBe(1);
    expect(JSON.stringify([log.mock.calls, radek.chyba])).not.toContain('TEST-osob');
  } finally { log.mockRestore(); }
});

it('zpráva chyby úložiště s obsahem podání se nepropíše do logu Workeru', async () => {
  const t = prostredi();
  t.bucket.put = async (_klic, telo) => { throw new Error('TEST-chyba ' + JSON.parse(String(telo)).pole.email); };
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect((await t.posli(podani())).status).toBe(503);
    expect(JSON.stringify(log.mock.calls)).not.toContain('test@example.com');
  } finally { log.mockRestore(); }
});
