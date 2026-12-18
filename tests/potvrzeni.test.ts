// Potvrzení návštěvníkovi (jen web skola): jen ověřené podání, jednou na podání, limity na web i adresu.
import { describe, expect, it } from 'vitest';
import { sites } from '../priklad';
import { LIMIT_POTVRZENI, LIMIT_POTVRZENI_ADRESA, znackaPotvrzeni } from '../src/potvrzeni';
import { ID, podani, prostredi } from './fakes';

const DEN = '2026-11-28';
const ORIGIN = 'https://skola.example.com';
const RODIC = 'rodic@example.org';
const POLE = { jmeno: 'TEST-Jana Nováková', dite: 'TEST-Eliška Tajná', narozeni: '2023-05-01', email: RODIC, telefon: '+420 777 000 000', dochazka: '5-dopoledni', zprava: 'TEST-soukromá zpráva', souhlas: 'ano' };

function skola(o: { id?: string; turnstile?: string; form?: string; pole?: Record<string, unknown> } = {}) {
  return new Request(`https://forms.example.com/s/skola/${o.form || 'prihlaska'}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ id: o.id ?? ID(), turnstile: o.turnstile ?? 'platny', stranka: 'https://skola.example.com/zapis', pole: o.pole ?? POLE }),
  });
}
function start(opts: Parameters<typeof prostredi>[0] = {}) {
  const t = prostredi(opts);
  t.stav.tsHost = 'skola.example.com';
  return t;
}
const rodici = (t: ReturnType<typeof prostredi>, adresa = RODIC) => t.email.sent.filter((m) => m.to.includes(adresa));

describe('Potvrzení návštěvníkovi', () => {
  it('registr: kontakt i texty jsou platné a jen u formulářů webu', () => {
    for (const s of sites.filter((x) => x.potvrzeni)) {
      expect(s.potvrzeni!.kontakt.email, s.id).toMatch(/^[a-z0-9._-]+@[a-z0-9.-]+[.][a-z]{2,}$/);
      expect(s.potvrzeni!.kontakt.telefon, s.id).toMatch(/^[+][0-9 ]{9,20}$/);
      for (const [k, x] of Object.entries(s.potvrzeni!.formulare)) {
        expect(Object.hasOwn(s.forms, k), `${s.id}/${k}`).toBe(true);
        expect(Object.values(s.forms[k].fields).some((f) => f.type === 'email'), `${s.id}/${k}`).toBe(true);
        expect([x.predmet, x.nadpis, ...x.odstavce].every((y) => y.length > 5 && !/[<>\n]/.test(y)), `${s.id}/${k}`).toBe(true);
      }
    }
  });

  it('ověřená přihláška: rodič dostane jedno potvrzení z adresy webu, odpověď jde školce, bez údajů z formuláře', async () => {
    const t = start();
    const id = ID();
    const res = await t.posli(skola({ id }));
    expect([res.status, await res.json()]).toEqual([200, { potvrzenka: id.slice(0, 12) }]);
    expect(t.email.sent.length).toBe(2);
    const [m] = rodici(t);
    expect(m.to).toEqual([RODIC]);
    expect(m.from).toEqual({ email: 'formular@notify.skola.example.com', name: 'TEST-škola' });
    expect(m.replyTo).toEqual({ email: 'info@skola.example.com', name: 'TEST-škola' });
    expect(m.subject).toBe('TEST-škola: vaši přihlášku jsme přijali');
    for (const obsah of [m.text, m.html!]) {
      expect(obsah).toContain('Děkujeme za přihlášku');
      expect(obsah).toContain('info@skola.example.com');
      expect(obsah).toContain(id.slice(0, 12));
      expect(obsah).not.toMatch(/Eliška|Nováková|2023-05-01|soukromá|777 000 000|rodic@example/);
    }
    expect(m.text).toContain('+420 000 000 001');
    expect(m.html).not.toMatch(/href="(mailto|tel):/);
    expect(m.html).toContain('+420 000 000 001');
    expect(m.attachments).toBeUndefined();
    expect(t.bucket.data.get(znackaPotvrzeni('skola', DEN, id))?.customMetadata).toMatchObject({ stav: 'ano', formular: 'prihlaska' });
    // Adresa rodiče se do technické značky neukládá, jen otisk.
    expect(JSON.stringify(t.bucket.data.get(znackaPotvrzeni('skola', DEN, id)))).not.toContain('rodic');
  });

  it('prohlídka má vlastní text', async () => {
    const t = start();
    await t.posli(skola({ form: 'prohlidka', pole: { jmeno: 'TEST-Jana', email: RODIC, souhlas: 'ano' } }));
    expect(rodici(t).map((m) => m.subject)).toEqual(['TEST-škola: vaši žádost o prohlídku jsme přijali']);
    expect(rodici(t)[0].text).toContain('Ozveme se vám s návrhem termínu.');
  });

  it('neověřené podání (výpadek nebo neplatný Turnstile) potvrzení neposílá, tým e-mail dostane', async () => {
    for (const ts of ['down', 'invalid'] as const) {
      const t = start({ ts });
      const res = await t.posli(skola());
      expect(res.status, ts).toBe(200);
      expect(rodici(t), ts).toEqual([]);
      expect(t.email.sent.length, ts).toBe(1);
      expect(t.bucket.keys('limity/skola/' + DEN + '/potvrzeni/'), ts).toEqual([]);
    }
  });

  it('opakované odeslání téhož podání pošle potvrzení jen jednou', async () => {
    const t = start();
    const id = ID();
    await t.posli(skola({ id }));
    await t.posli(skola({ id }));
    expect(rodici(t).length).toBe(1);
  });

  it('limit na adresu: třetí podání téhož rodiče v jednom dni už potvrzení nedostane, tým ano', async () => {
    const t = start();
    for (let i = 0; i < LIMIT_POTVRZENI_ADRESA + 1; i++) await t.posli(skola({ pole: { ...POLE, email: i === 1 ? 'Rodic@Example.org' : RODIC } }));
    expect(t.email.sent.filter((m) => m.to.some((a) => a.toLowerCase() === RODIC)).length).toBe(LIMIT_POTVRZENI_ADRESA);
    expect(t.email.sent.filter((m) => m.to.includes('admin@example.com')).length).toBe(LIMIT_POTVRZENI_ADRESA + 1);
    // Jiný rodič potvrzení dostane.
    await t.posli(skola({ pole: { ...POLE, email: 'jiny@example.org' } }));
    expect(rodici(t, 'jiny@example.org').length).toBe(1);
  });

  it('denní limit webu: nad limit se potvrzení neposílá, správce dostane jedno upozornění, podání platí', async () => {
    const t = start();
    for (let i = 0; i < LIMIT_POTVRZENI; i++) t.bucket.data.set(znackaPotvrzeni('skola', DEN, `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`), { body: '', customMetadata: { adresa: 'x' + i, stav: 'ano' } });
    for (let i = 0; i < 2; i++) expect((await t.posli(skola())).status).toBe(200);
    expect(rodici(t)).toEqual([]);
    expect(t.email.sent.filter((m) => m.subject === 'Brána: TEST-škola přes denní limit potvrzení').map((m) => m.to)).toEqual([['admin@example.com']]);
    expect(t.bucket.keys('podani/skola/').length).toBe(2);
  });

  it('selhání pošty nemění odpověď a značka má stav selhalo', async () => {
    const t = start();
    t.email.fail = true;
    const id = ID();
    const res = await t.posli(skola({ id }));
    expect([res.status, await res.json()]).toEqual([200, { potvrzenka: id.slice(0, 12) }]);
    expect(t.bucket.data.get(znackaPotvrzeni('skola', DEN, id))?.customMetadata).toMatchObject({ stav: 'selhalo' });
  });

  it('web bez volby potvrzeni návštěvníkovi nic neposílá', async () => {
    const t = prostredi();
    await t.posli(podani({ pole: { name: 'TEST-Jan', email: RODIC, message: 'TEST-zpráva' } }));
    expect(rodici(t)).toEqual([]);
    expect(t.email.sent.length).toBe(1);
  });
});
