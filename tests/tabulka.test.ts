// Kopie podání do Google Tabulky (jen web skola): podpis, pravidla, výpadek Googlu, opakování z cronu, strop.
import { describe, expect, it } from 'vitest';
import { sites } from '../priklad';
import { souhrn } from '../src/souhrn';
import { MAX_POKUSU_TABULKY, STROP_TABULKY, dohnatTabulky, nastaveni, podpis, telo, znacka } from '../src/tabulka';
import { obnova } from '../src/zaloha';
import { GS_HMAC, GS_URL, ID, podani, prostredi } from './fakes';

const DEN = '2026-11-28';
const TED = Date.parse('2026-11-28T10:00:00Z');
const POZDEJI = TED + 10 * 60_000;
const ORIGIN = 'https://skola.example.com';
const POLE = { jmeno: 'TEST-Jana Nováková', dite: 'TEST-Eliška', email: 'test@example.com', telefon: '+420 777 000 000', dochazka: '5-dopoledni', zprava: 'TEST-zpráva', souhlas: 'ano' };

function skola(o: { id?: string; turnstile?: string; form?: string; pole?: Record<string, unknown>; stranka?: string } = {}) {
  return new Request(`https://forms.example.com/s/skola/${o.form || 'prihlaska'}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ id: o.id ?? ID(), turnstile: o.turnstile ?? 'platny', stranka: o.stranka ?? 'https://skola.example.com/zapis', pole: o.pole ?? POLE }),
  });
}
function start(opts: Parameters<typeof prostredi>[0] = {}) {
  const t = prostredi({ tabulka: true, ...opts });
  t.stav.tsHost = 'skola.example.com';
  return t;
}
const stavZnacky = (t: ReturnType<typeof prostredi>, id: string) => t.bucket.data.get(znacka('skola', DEN, id))?.customMetadata;

describe('Google Tabulka', () => {
  it('při záměně hostů určuje prostředí i uloženou adresu Origin', async () => {
    for (const [host, podvrh, prostredi] of [
      ['nahled.example.com', 'skola.example.com', 'dev'],
      ['skola.example.com', 'nahled.example.com', 'produkce'],
    ]) {
      const t = start();
      t.stav.tsHost = host;
      const req = skola({ stranka: 'https://' + podvrh + '/zapis?test=1#test' });
      req.headers.set('Origin', 'https://' + host);
      expect((await t.posli(req)).status).toBe(200);
      const stranka = 'https://' + host + '/zapis';
      expect(t.bucket.json(t.bucket.keys('podani/')[0]).stranka).toBe(stranka);
      expect(JSON.parse(t.stav.gsVolani[0].data)).toMatchObject({ stranka, prostredi });
    }
  });

  it('ověřené podání: jeden podepsaný POST na web app, jen pole z registru, značka `ano`', async () => {
    const t = start();
    const id = ID();
    const res = await t.posli(skola({ id, pole: { ...POLE, fg_hp: '', neznamé: 'x' } }));
    expect([res.status, await res.json()]).toEqual([200, { potvrzenka: id.slice(0, 12) }]);
    expect(t.stav.gsVolani.length).toBe(1);
    const v = t.stav.gsVolani[0];
    expect(v.url).toBe(GS_URL);
    expect([v.init.method, (v.init.headers as Record<string, string>)['Content-Type'], v.init.redirect]).toEqual(['POST', 'application/json', 'follow']);
    expect(v.podpis).toBe(await podpis(v.data, GS_HMAC));
    expect(v.podpis).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(v.data)).toEqual({
      cas: new Date(TED).toISOString(), prijato: new Date(TED).toISOString(), web: 'skola', formular: 'prihlaska', potvrzenka: id.slice(0, 12), id,
      overeno: true, prostredi: 'produkce', stranka: 'https://skola.example.com/zapis', pole: POLE,
    });
    // Klíč ani nic interního se neposílá.
    expect(JSON.stringify(v.init)).not.toContain(GS_HMAC);
    expect(v.data).not.toMatch(/fg_hp|turnstile|limity|podani\//);
    expect(stavZnacky(t, id)).toMatchObject({ stav: 'ano', pokusy: '0' });
    expect(t.email.tymu.length).toBe(1);
  });

  it('podpis odpovídá známému vektoru HMAC-SHA256 (shoda s Apps Scriptem)', async () => {
    expect(await podpis('The quick brown fox jumps over the lazy dog', 'key')).toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  });

  it('neověřené podání má overeno=false a neplatná stránka nezmění prostředí', async () => {
    const t = start({ ts: 'down' });
    await t.posli(skola());
    await t.posli(new Request('https://forms.example.com/s/skola/prohlidka', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://nahled.example.com' },
      body: JSON.stringify({ id: ID(), turnstile: 'x', stranka: 'https://nahled.example.com/', pole: { jmeno: 'TEST-Jana', email: 'test@example.com', souhlas: 'ano' } }),
    }));
    await t.posli(skola({ stranka: 'nesmysl' }));
    expect(t.stav.gsVolani.map((v) => JSON.parse(v.data)).map((d) => [d.formular, d.overeno, d.prostredi])).toEqual([
      ['prihlaska', false, 'produkce'], ['prohlidka', false, 'dev'], ['prihlaska', false, 'produkce'],
    ]);
  });

  it('jiný web než skola a web bez nastavených secrets do Googlu nic neposílá', async () => {
    const t = prostredi({ tabulka: true });
    expect((await t.posli(podani())).status).toBe(200);
    expect(t.stav.gsVolani).toEqual([]);
    for (const tabulka of [false, { url: 'https://example.com/exec' }, { url: 'http://script.google.com/macros/s/TEST-nasazeni-000000000000000000/exec' }, { hmac: 'kratky' }]) {
      const u = start({ tabulka });
      expect((await u.posli(skola())).status).toBe(200);
      expect(await dohnatTabulky(u.env, sites, POZDEJI, u.fetch)).toEqual({ zapsano: 0, odmitnuto: 0, vypadek: false });
      expect(u.stav.gsVolani).toEqual([]);
      expect(u.bucket.keys('limity/skola/').filter((k) => k.includes('/tabulka/'))).toEqual([]);
      expect(nastaveni(u.env, sites.find((s) => s.id === 'skola')!)).toBeNull();
    }
    expect(sites.filter((s) => s.tabulka).map((s) => s.id)).toEqual(['skola']);
  });

  it('výpadek Googlu nemění odpověď ani e-mail týmu; cron zápis dožene a pokusy se nepočítají', async () => {
    for (const gs of ['down', 'http500', 'podpis'] as const) {
      const t = start();
      const ok = start();
      t.stav.gs = gs;
      const id = ID();
      const [a, b] = [await t.posli(skola({ id })), await ok.posli(skola({ id }))];
      expect([a.status, await a.json()], gs).toEqual([b.status, await b.json()]);
      expect(t.email.tymu.map((m) => [m.subject, m.to, m.text]), gs).toEqual(ok.email.tymu.map((m) => [m.subject, m.to, m.text]));
      expect(t.bucket.data.get(`podani/skola/${DEN}/${id}.json`)?.customMetadata, gs).toEqual(ok.bucket.data.get(`podani/skola/${DEN}/${id}.json`)?.customMetadata);
      expect(stavZnacky(t, id), gs).toMatchObject({ stav: 'ceka', pokusy: '0' });
      // Výpadek trvá: cron skončí po prvním pokusu, nic neodloží.
      t.stav.now = POZDEJI;
      expect(await dohnatTabulky(t.env, sites, POZDEJI, t.fetch), gs).toEqual({ zapsano: 0, odmitnuto: 0, vypadek: true });
      expect(stavZnacky(t, id), gs).toMatchObject({ stav: 'ceka', pokusy: '0' });
      // Google zpět: další běh zapíše, třetí už nic neposílá.
      t.stav.gs = 'ok';
      const volani = t.stav.gsVolani.length;
      expect(await dohnatTabulky(t.env, sites, POZDEJI + 600_000, t.fetch), gs).toEqual({ zapsano: 1, odmitnuto: 0, vypadek: false });
      expect(JSON.parse(t.stav.gsVolani.at(-1)!.data), gs).toMatchObject({ id, cas: new Date(POZDEJI + 600_000).toISOString(), prijato: new Date(TED).toISOString(), overeno: true });
      expect(stavZnacky(t, id), gs).toMatchObject({ stav: 'ano' });
      await dohnatTabulky(t.env, sites, POZDEJI + 1_200_000, t.fetch);
      expect(t.stav.gsVolani.length, gs).toBe(volani + 1);
      expect(t.email.tymu.length, gs).toBe(1);
    }
  });

  it('cron nesahá na čerstvé podání a po úspěchu neposílá znovu (opakování webu také ne)', async () => {
    const t = start();
    t.stav.gs = 'down';
    const id = ID();
    await t.posli(skola({ id }));
    t.stav.gs = 'ok';
    expect(await dohnatTabulky(t.env, sites, TED + 60_000, t.fetch)).toEqual({ zapsano: 0, odmitnuto: 0, vypadek: false });
    expect(await dohnatTabulky(t.env, sites, POZDEJI, t.fetch)).toEqual({ zapsano: 1, odmitnuto: 0, vypadek: false });
    const volani = t.stav.gsVolani.length;
    expect((await t.posli(skola({ id }))).status).toBe(200);
    expect(t.stav.gsVolani.length).toBe(volani);
    expect(t.stav.gsRadky).toEqual([id]);
  });

  it('podání, které skript trvale odmítá, se po pěti pokusech odloží a neblokuje ostatní', async () => {
    const t = start();
    t.stav.gs = 'odmitne';
    const vadne = ID();
    await t.posli(skola({ id: vadne }));
    expect(stavZnacky(t, vadne)).toMatchObject({ stav: 'ceka', pokusy: '1', chyba: 'formular' });
    for (let i = 2; i <= MAX_POKUSU_TABULKY; i++) {
      expect(await dohnatTabulky(t.env, sites, TED + i * 600_000, t.fetch)).toEqual({ zapsano: 0, odmitnuto: 1, vypadek: false });
      expect(stavZnacky(t, vadne)).toMatchObject({ stav: i < MAX_POKUSU_TABULKY ? 'ceka' : 'odlozeno', pokusy: String(i) });
    }
    t.stav.gs = 'ok';
    const dalsi = ID();
    t.stav.now = TED + 6 * 600_000;
    await t.posli(skola({ id: dalsi }));
    const volani = t.stav.gsVolani.length;
    await dohnatTabulky(t.env, sites, TED + 8 * 600_000, t.fetch);
    expect(t.stav.gsVolani.length).toBe(volani);
    expect(stavZnacky(t, vadne)).toMatchObject({ stav: 'odlozeno' });
    expect(t.stav.gsRadky).toEqual([dalsi]);
  });

  it('podezřelé podání (starší záznam s vyplněnou pastí) do tabulky nejde, podání bez značky ano', async () => {
    const t = start();
    const [podezrele, bezZnacky] = [ID(), ID()];
    const zaznam = (id: string, stav: string) => JSON.stringify({ id, web: 'skola', formular: 'prohlidka', prijato_utc: new Date(TED).toISOString(), prijato_praha: '', stav, turnstile: 'overeno', pole: { jmeno: 'TEST-Jana', email: 'test@example.com', souhlas: 'ano' }, stranka: 'https://skola.example.com/' });
    t.bucket.data.set(`podani/skola/${DEN}/${podezrele}.json`, { body: zaznam(podezrele, 'podezrele'), customMetadata: { stav: 'podezrele', cas: new Date(TED).toISOString() } });
    t.bucket.data.set(`podezrele/skola/${DEN}/${ID()}.json`, { body: '{}', customMetadata: { stav: 'podezrele', cas: new Date(TED).toISOString() } });
    t.bucket.data.set(`podani/skola/${DEN}/${bezZnacky}.json`, { body: zaznam(bezZnacky, 'neovereno'), customMetadata: { stav: 'neovereno', cas: new Date(TED).toISOString() } });
    t.bucket.data.set(`podani/skola/${DEN}/${bezZnacky}-zaloha.json`, { body: zaznam(bezZnacky, 'neovereno'), customMetadata: { stav: 'neovereno', cas: new Date(TED).toISOString() } });
    expect(await dohnatTabulky(t.env, sites, POZDEJI, t.fetch)).toEqual({ zapsano: 1, odmitnuto: 0, vypadek: false });
    expect(t.stav.gsVolani.map((v) => JSON.parse(v.data)).map((d) => [d.id, d.overeno])).toEqual([[bezZnacky, false]]);
  });

  it('podání přijaté přes zálohu D1 se po obnově do R2 zapíše do tabulky cronem', async () => {
    const t = start({ zaloha: true });
    t.bucket.vypadek = true;
    const id = ID();
    expect((await t.posli(skola({ id }))).status).toBe(200);
    expect(t.stav.gsVolani).toEqual([]);
    t.bucket.vypadek = false;
    await obnova(t.env, sites, POZDEJI);
    expect(await dohnatTabulky(t.env, sites, POZDEJI, t.fetch)).toEqual({ zapsano: 1, odmitnuto: 0, vypadek: false });
    expect(JSON.parse(t.stav.gsVolani[0].data)).toMatchObject({ id, overeno: false, pole: POLE });
  });

  it('denní strop: nad strop se do Googlu neposílá, podání i e-mail platí dál a souhrn to vypíše', async () => {
    const t = start();
    for (let i = 0; i < STROP_TABULKY; i++) t.bucket.data.set(znacka('skola', DEN, `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`), { body: '', customMetadata: { stav: 'ano', pokusy: '0', cas: new Date(TED).toISOString() } });
    const id = ID();
    expect((await t.posli(skola({ id }))).status).toBe(200);
    expect(t.stav.gsVolani).toEqual([]);
    expect(stavZnacky(t, id)).toMatchObject({ stav: 'strop' });
    expect(t.email.tymu.length).toBe(1);
    // Cron: podání bez značky nad stropem dostane značku `strop`, nic neodejde.
    const bez = ID();
    t.bucket.data.set(`podani/skola/${DEN}/${bez}.json`, { body: '{}', customMetadata: { stav: 'overeno', cas: new Date(TED).toISOString() } });
    expect(await dohnatTabulky(t.env, sites, POZDEJI, t.fetch)).toEqual({ zapsano: 0, odmitnuto: 0, vypadek: false });
    expect(stavZnacky(t, bez)).toMatchObject({ stav: 'strop' });
    expect(t.stav.gsVolani).toEqual([]);
    t.email.sent.length = 0;
    await souhrn(t.env, sites, DEN);
    const m = t.email.sent.find((x) => x.subject.startsWith('TEST-škola: souhrn'))!;
    expect(m.text).toContain(`Google Tabulka: zapsáno ${STROP_TABULKY}, čeká 0, odloženo po chybách 0, nad denní strop 2`);
    expect(m.html).toContain('Google Tabulka: zapsáno');
  });

  it('ranní souhrn: čekající a odložené zápisy jsou vidět; web bez tabulky řádek nemá', async () => {
    const t = start();
    t.stav.gs = 'down';
    await t.posli(skola());
    t.stav.gs = 'ok';
    await t.posli(skola());
    t.stav.tsHost = 'example.com';
    await t.posli(podani());
    t.email.sent.length = 0;
    await souhrn(t.env, sites, DEN);
    expect(t.email.sent.find((x) => x.subject.startsWith('TEST-škola: souhrn'))!.text).toContain('Google Tabulka: zapsáno 1, čeká 1, odloženo po chybách 0, nad denní strop 0');
    expect(t.email.sent.find((x) => x.subject.startsWith('TEST-web: souhrn'))!.text).not.toContain('Google Tabulka');
  });

  it('tělo nad limit Apps Scriptu se zkrátí v nejdelším poli a podpis sedí', async () => {
    const site = sites.find((x) => x.id === 'skola')!;
    const p = { id: ID(), web: 'skola', formular: 'prihlaska', prijato_utc: '', prijato_praha: '', stav: 'overeno' as const, turnstile: 'overeno', stranka: 'https://skola.example.com/zapis', pole: { ...POLE, zprava: '"'.repeat(9000) } };
    const obalka = JSON.parse(await telo(site, p, GS_HMAC, TED)) as { data: string; podpis: string };
    expect(JSON.stringify(obalka).length).toBeLessThanOrEqual(19_000);
    expect(obalka.podpis).toBe(await podpis(obalka.data, GS_HMAC));
    expect(JSON.parse(obalka.data).pole.zprava).toContain('zkráceno');
    expect(JSON.parse(obalka.data).pole.jmeno).toBe(POLE.jmeno);
    // Podání bez platného času přijetí (nebo s časem v budoucnu) pole `prijato` nenese, skript pak použije `cas`.
    expect(JSON.parse(obalka.data)).not.toHaveProperty('prijato');
    expect(JSON.parse(JSON.parse(await telo(site, { ...p, prijato_utc: new Date(TED + 1000).toISOString() }, GS_HMAC, TED)).data)).not.toHaveProperty('prijato');
    expect(JSON.parse(JSON.parse(await telo(site, { ...p, prijato_utc: 'C:\cesta' }, GS_HMAC, TED)).data)).not.toHaveProperty('prijato');
    // Běžná nejdelší zpráva z webu (3000 znaků) se vejde celá.
    const bezne = JSON.parse(JSON.parse(await telo(site, { ...p, pole: { ...POLE, zprava: '"'.repeat(3000) } }, GS_HMAC, TED)).data);
    expect(bezne.pole.zprava.length).toBe(3000);
  });
});
