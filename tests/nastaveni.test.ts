import { souhrn } from '../src/posta/souhrn';
import { sites } from '../priklad';
import { overWeby, nactiWeb } from '../src/jadro/nastaveni';
import { expect, it } from 'vitest';
import { overWeb } from '../src/beh/server';
import { podani, prostredi } from './fakes';
import { web } from './databaze';

it.each([
  ['potvrzeni.kontakt', { potvrzeni: { ...web.potvrzeni, kontakt: { email: 'test@example.com', telefon: 'TEST' } } }],
  ['hosts', { hosts: ['123.045.0.1'] }], ['texty.predmet', { texty: { predmet: '{preklep}' } }],
  ['team', { team: 'TEST' }], ['hosts', { hosts: ['https://example.com'] }],
  ['jazyk', { jazyk: 'xx' }], ['limity', { limity: { emaily: -1 } }],
  ['limity', { limity: { preklep: 1 } }], ['vzhled', { vzhled: { akcent: 'red" onclick="', hlavicka: '#112233' } }],
  ['tabulka', { tabulka: { klic: 'TEST', test: ['jiny.example.com'] } }],
  ['potvrzeni', { potvrzeni: { ...web.potvrzeni, formulare: { chybi: {} } } }],
  ['forms', { forms: { kontakt: { title: 'TEST', fields: {} } } }],
  ['fields', { forms: { kontakt: { title: 'TEST', fields: { a: { type: 'chyba', max: 1, required: true } } } } }],
  ['files', { forms: { kontakt: { ...web.forms.kontakt, files: { pole: [], max: 1, mb: 1 } } } }],
  ['texty', { texty: { preklep: 'TEST' } }], ['heslo', { heslo: 'TEST' }],
] as const)('při startu uvede vadné nastavení %s', (klic, zmena) => {
  expect(() => overWeb({ ...web, ...zmena })).toThrow(klic);
});

it('jazyk, vlastní text a limity platí jen pro daný web', async () => {
  const site = { ...web, jazyk: 'en' as const, limity: { emaily: 1, podani: 2 },
    texty: { pole: 'TEST-fields', pozdrav: 'TEST-hello' } };
  const t = prostredi({ sites: [site] });
  t.env.TS_TEST = 'TEST';
  t.stav.tsHost = site.hosts[0];
  const posli = (pole: Record<string, string>, turnstile = 'platny') =>
    t.posli(podani({ web: site.id, form: 'kontakt', origin: 'https://example.com', pole, turnstile }));
  expect(await (await posli({})).json()).toMatchObject({ chyba: 'TEST-fields' });
  const pole = { email: 'test@example.com', message: 'TEST' };
  expect((await posli(pole)).status).toBe(200);
  expect(t.email.sent[0].html).toContain('<html lang="en">');
  expect(t.email.sent[0].html).toContain('Form details');
  expect(t.email.sent[1].text).toContain('TEST-hello');
  expect((await posli(pole)).status).toBe(200);
  expect(t.email.sent.filter(m => m.subject.includes('TEST-kontakt'))).toHaveLength(1);
  const plno = await posli(pole, '');
  expect(plno.status).toBe(503);
  expect(await plno.json()).toMatchObject({ chyba: 'The form is temporarily busy. Please email tym@example.com' });
});

it('vadný web uprostřed registru, prázdný seznam i duplicitní ID zastaví start', () => {
  expect(() => overWeby([web, { ...web, id: 'vadny', hosts: [] }, { ...web, id: 'dalsi' }])).toThrow(/vadny.*hosts/);
  expect(() => overWeby([web, web])).toThrow(/Duplicitní ID/);
  expect(() => overWeby([{ ...web, turnstile: '' }])).toThrow(/turnstile/);
  expect(() => overWeby([])).toThrow(/prázdný/);
  expect(() => nactiWeb('{')).toThrow(/WEB_JSON/);
});

it('anglický souhrn a upozornění obsahují limity webu a bezpečně vypíšou vlastní text', async () => {
  const site = { ...sites[0], jazyk: 'en' as const, limity: { neoverene: 1 },
    texty: { souhrnNadpis: 'TEST-<pokus>', predmet: '{formular} TEST-{kontakt}' } };
  const t = prostredi({ sites: [site] });
  for (let i = 0; i < 2; i++) await t.posli(podani({ turnstile: '' }));
  await souhrn(t.env, [site], '2026-11-28');
  expect(t.email.sent.map(m => m.subject)).toEqual([
    '[Unverified] Kontakt TEST-TEST-Jan', 'Gateway: TEST-web exceeded the daily email limit',
    'TEST-web: form summary for 2026-11-28',
  ]);
  expect(t.email.sent[1].text).toContain('1 unverified');
  expect(t.email.sent[2].html).toContain('TEST-&lt;pokus&gt;');
  expect(t.email.sent[2].text).toContain('unverified 2');
});

it('neověřené a ověřené zálohy mají oddělené kvóty webu', async () => {
  const t = prostredi({ sites: [{ ...sites[0], limity: { zalohaNeoverene: 1, zalohaOverene: 2 } }], zaloha: true });
  t.bucket.vypadek = true;
  const stavy = [];
  for (const turnstile of ['', '', 'platny', 'platny', 'platny']) stavy.push((await t.posli(podani({ turnstile }))).status);
  expect(stavy).toEqual([200, 503, 200, 200, 503]);
  expect(t.d1.radky()).toHaveLength(3);
});

it('vlastní limit těla se nepřenáší na jiný web', async () => {
  const t = prostredi({ sites: [{ ...sites[0], limity: { telo: 64 } }, sites[3]] });
  expect((await t.posli(podani())).status).toBe(413);
  expect((await t.posli(podani({ web: 'odber', origin: 'https://odber.example.com', form: 'growth-newsletter',
    pole: { email: 'test@example.com', subscription: 'TEST' } }))).status).toBe(200);
});

it('při výpadku dostane správce jednoho anglického webu anglický stav zálohy', async () => {
  const site = { ...sites[0], jazyk: 'en' as const };
  const t = prostredi({ sites: [site], zaloha: true });
  t.bucket.vypadek = true;
  expect((await t.posli(podani())).status).toBe(200);
  expect(t.email.sent[0].subject).toContain('R2 unavailable');
  t.bucket.vypadek = false;
  await souhrn(t.env, [site], '2026-11-28');
  expect(t.email.sent[1].text).toContain('awaiting recovery 1');
});

it('R2 respektuje vlastní strop tabulky, potvrzení webu i potvrzení na adresu', async () => {
  const site = { ...sites[1], limity: { naAdresu: 1, potvrzeni: 2, tabulka: 1 } };
  const t = prostredi({ sites: [site], tabulka: true });
  t.stav.tsHost = site.hosts[0];
  for (const email of ['a@example.com', 'a@example.com', 'b@example.com', 'c@example.com']) {
    const odp = await t.posli(podani({ web: site.id, form: 'prohlidka', origin: 'https://' + site.hosts[0],
      pole: { jmeno: 'TEST', email, souhlas: 'ano' } }));
    expect(odp.status).toBe(200);
  }
  expect(t.stav.gsVolani).toHaveLength(1);
  expect(t.email.sent.filter(m => m.subject.includes('žádost')).map(m => m.to)).toEqual([['a@example.com'], ['b@example.com']]);
  expect(t.email.sent.filter(m => m.subject.includes('limit potvrzení'))).toHaveLength(1);
});
