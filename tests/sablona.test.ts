// E-maily mají textovou verzi a české popisky. Nic od návštěvníka neprojde jako HTML.
import { describe, expect, it } from 'vitest';
import { sites } from '../priklad';
import { obsahTymu } from '../src/sablona';
import { htmlSouhrnu } from '../src/sablona';
import { podani, prostredi } from './fakes';

const priklad = sites.find((s) => s.id === 'priklad')!;
const zaklad = { id: '00000000-0000-4000-8000-000000000001', web: 'priklad', formular: 'contact', prijato_utc: '', prijato_praha: '2026-11-28 11:00:00', turnstile: 'overeno', stranka: 'https://example.com/kontakt' };

describe('Šablona e-mailu týmu', () => {
  it('e-mail týmu má HTML i text, s českými popisky, bez tlačítka a bez mailto odkazů', async () => {
    const t = prostredi();
    await t.posli(podani({ pole: { name: 'TEST-Jan', email: 'test@example.com', company: 'TEST s.r.o.', message: 'TEST-řádek 1\nřádek 2' } }));
    const m = t.email.sent[0];
    expect(m.html).toContain('<!doctype html>');
    expect(m.html).toContain('>Firma<');
    expect(m.html).not.toMatch(/href="(mailto|tel):/);
    expect(m.html).not.toContain('Napsat odpověď');
    expect(m.html).toContain('stačí na tento e-mail běžně odpovědět');
    expect(m.html).toContain('test@example.com');
    expect(m.html).toContain('TEST-řádek 1<br>řádek 2');
    expect(m.text).toContain('Firma: TEST s.r.o.');
    expect(m.text).not.toContain('company:');
  });

  it('nic od návštěvníka neprojde jako HTML ani jako odkaz', () => {
    const p = { ...zaklad, stav: 'overeno' as const, pole: { name: '<script>alert(1)</script>', email: 'x"onmouseover=1@example.com', company: 'javascript:alert(1)', message: '<img src=x onerror=1>', context: 'http://example.com' } };
    const { html } = obsahTymu({ site: priklad, form: priklad.forms.contact, p, jmeno: p.pole.name, email: '', prilozeno: false, adminTo: 'admin@example.com' });
    expect(html).not.toMatch(/<script|<img|"onmouseover|href="javascript|href="http:/);
    expect(html).toContain("&lt;img src=x onerror=1&gt;");
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('Odpovědět</a>');
  });

  it('neověřené podání má varování nahoře v HTML i v textu', () => {
    const p = { ...zaklad, stav: 'neovereno' as const, pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST' } };
    const o = obsahTymu({ site: priklad, form: priklad.forms.contact, p, jmeno: 'TEST-Jan', email: 'test@example.com', prilozeno: false, adminTo: 'admin@example.com' });
    expect(o.html).toContain('<strong>Neověřeno.</strong>');
    expect(o.text).toContain('NEOVĚŘENO');
  });

  it('každý web a formulář z registru se vykreslí bez chyby', () => {
    for (const site of sites)
      for (const form of Object.values(site.forms)) {
        const pole = Object.fromEntries(Object.keys(form.fields).map((k) => [k, form.fields[k].type === 'email' ? 'test@example.com' : 'TEST']));
        const o = obsahTymu({ site, form, p: { ...zaklad, web: site.id, stav: 'overeno', pole }, jmeno: 'TEST', email: 'test@example.com', prilozeno: false, adminTo: 'admin@example.com' });
        expect(o.html, site.id).toContain(site.title.replace('&', '&amp;'));
      }
  });

  it('TEST-škola: oba formuláře přijmou skutečná pole webu, e-mail má vlastní popisky a čitelnou docházku', async () => {
    const origin = 'https://nahled.example.com';
    const spolecne = { jmeno: 'TEST-Jana Nováková', email: 'test@example.com', telefon: '+420 777 000 000', zprava: 'TEST-zpráva', souhlas: 'ano' };
    const t = prostredi();
    t.stav.tsHost = 'nahled.example.com';
    const prihlaska = { ...spolecne, dite: 'TEST-Eliška', narozeni: '2023-05-01', nastup: 'Září 2027', dochazka: '5-dopoledni' };
    expect((await t.posli(podani({ web: 'skola', form: 'prihlaska', origin, pole: { ...prihlaska, neznamé: 'x' } }))).status).toBe(200);
    expect((await t.posli(podani({ web: 'skola', form: 'prohlidka', origin, pole: { ...spolecne, vek: '3 roky' } }))).status).toBe(200);
    expect(t.bucket.keys('podani/skola/').map((k) => t.bucket.json(k).pole).sort((x, y) => Object.keys(y).length - Object.keys(x).length)).toEqual([prihlaska, { ...spolecne, vek: '3 roky' }]);
    const m = t.email.sent.find((x) => x.subject.includes('Přihláška'))!;
    expect(m.subject).toBe('TEST-škola: Přihláška – TEST-Jana Nováková');
    expect(m.to).toEqual(['admin@example.com', 'kopie@example.com']);
    // Oba formuláře jdou oběma příjemcům; ranní souhrn dál jen na ADMIN_TO.
    expect(t.email.tymu.map((x) => x.to)).toEqual([['admin@example.com', 'kopie@example.com'], ['admin@example.com', 'kopie@example.com']]);
    for (const cast of ['>Rodič<', '>Datum narození dítěte<', '>Předpokládaný nástup<', '>Docházka<', '5 dní, dopolední', 'Září 2027'])
      expect(m.html).toContain(cast);
    expect(m.text).toContain('Docházka: 5 dní, dopolední');
    // Telefon do 40 znaků jako na webu, delší odmítne; povinná jsou jen pole povinná na webu.
    expect((await t.posli(podani({ web: 'skola', form: 'prohlidka', origin, pole: { ...spolecne, telefon: '1'.repeat(40) } }))).status).toBe(200);
    const dlouhy = await t.posli(podani({ web: 'skola', form: 'prohlidka', origin, pole: { ...spolecne, telefon: '1'.repeat(41) } }));
    expect([dlouhy.status, await dlouhy.json()]).toEqual([422, { chyba: 'Zkontrolujte vyplněná pole', pole: ['telefon'] }]);
    const bezDitete = await t.posli(podani({ web: 'skola', form: 'prihlaska', origin, pole: spolecne }));
    expect([bezDitete.status, ((await bezDitete.json()) as { pole: string[] }).pole]).toEqual([422, ['dite']]);
    // Ostrá doména (i s www) projde, cizí původ ne.
    expect((await t.posli(podani({ web: 'skola', form: 'prihlaska', origin: 'https://example.com', pole: prihlaska }))).status).toBe(403);
    for (const host of ['skola.example.com', 'www.skola.example.com']) {
      const o = prostredi();
      o.stav.tsHost = host;
      expect((await o.posli(podani({ web: 'skola', form: 'prihlaska', origin: `https://${host}`, pole: prihlaska }))).status, host).toBe(200);
      expect(o.bucket.keys('podani/skola/').map((k) => o.bucket.json(k).stav)).toEqual(['overeno']);
    }
    // Jinde zůstává popisek pole `narozeni` beze změny.
    const mk = sites.find((s) => s.id === 'kurzy')!;
    const o = obsahTymu({ site: mk, form: mk.forms.prihlaska, p: { ...zaklad, web: 'kurzy', stav: 'overeno', pole: { narozeni: '2019' } }, jmeno: '', email: '', prilozeno: false, adminTo: 'admin@example.com' });
    expect(o.html).toContain('>Rok narození<');
  });

  it('souhrn jednoho webu jde jako HTML s počty', () => {
    const html = htmlSouhrnu('2026-11-27', { site: priklad, overena: 2, neoverena: 1, podezrela: 0, limit: 0, radky: [{ cas: '09:15', formular: 'contact', jmeno: '<b>x</b>', odesilatel: 'a@example.com', stav: 'Turnstile ověřeno', poznamky: [], zprava: 'TEST' }] });
    expect(html).toContain('Podání za 2026-11-27');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});
