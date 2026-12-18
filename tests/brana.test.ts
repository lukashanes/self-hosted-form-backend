import { afterEach, describe, expect, it, vi } from 'vitest';
import { sites } from '../priklad';
import { ranniSouhrn, souhrn } from '../src/souhrn';
import { ID, naplnit, podani, prostredi } from './fakes';

const DEN = '2026-11-28';
const PREFIX = `podani/priklad/${DEN}/`;
afterEach(() => vi.useRealTimers());

describe('brána A', () => {
  function seSouhlasem(required: boolean) {
    const site = structuredClone(sites.find(s => s.id === 'priklad')!);
    site.forms.contact.fields.souhlas = { type: 'consent', required, max: 40 };
    const t = prostredi({ sites: [site] });
    const posli = (souhlas: unknown) => t.posli(podani({ pole: { name: 'TEST', message: 'TEST', email: 'test@example.com', souhlas } }));
    return { t, posli };
  }

  it('povinný souhlas při výslovném nesouhlasu vrací 422', async () => {
    const { t, posli } = seSouhlasem(true);
    for (const v of [false, 'false', '0', 'ne', 'no', 'off', ' NE ']) {
      const r = await posli(v);
      expect(r.status).toBe(422);
      expect(await r.json()).toMatchObject({ pole: ['souhlas'] });
    }
    expect(t.bucket.keys('podani/')).toHaveLength(0);
    expect(t.email.sent).toHaveLength(0);
  });

  it('nepovinný nesouhlas je v obou verzích e-mailu Ne', async () => {
    const { t, posli } = seSouhlasem(false);
    for (const v of [false, 'false', '0', 'ne', 'no', 'off', ' OFF ']) {
      expect((await posli(v)).status).toBe(200);
      const mail = t.email.sent.at(-1)!;
      expect(mail.text.includes('Souhlas: Ne')).toBe(true);
      expect(mail.html?.includes('>Ne</td>')).toBe(true);
    }
  });

  it('souhlas přijímá i vlastní kladné hodnoty bez změny uloženého textu', async () => {
    const { t, posli } = seSouhlasem(true);
    for (const v of ['ano', 'yes', 'on', true, 'souhlasím']) {
      expect((await posli(v)).status).toBe(200);
      expect(t.email.sent.at(-1)!.text.includes('Souhlas: Ano')).toBe(true);
      expect(t.bucket.json(t.bucket.keys('podani/').at(-1)!).pole.souhlas).toBe(String(v));
    }
  });

  it('T1 platné podání s Turnstile: 200, objekt v podani/, 1 e-mail s Reply-To', async () => {
    const t = prostredi();
    const id = ID();
    const res = await t.posli(podani({ id }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ potvrzenka: id.slice(0, 12) });
    expect(t.bucket.keys('podani/')).toEqual([`${PREFIX}${id}.json`]);
    const obj = t.bucket.json(`${PREFIX}${id}.json`);
    expect(obj).toMatchObject({ id, web: 'priklad', formular: 'contact', stav: 'overeno', turnstile: 'overeno', stranka: 'https://example.com/kontakt' });
    expect(obj.pole).toEqual({ name: 'TEST-Jan', email: 'test@example.com', message: 'TEST-zpráva' });
    expect(JSON.stringify(obj)).not.toMatch(/ip|CF-Connecting/i);
    expect(t.bucket.data.get(`${PREFIX}${id}.json`)!.customMetadata).toMatchObject({ stav: 'overeno', email: 'ano', jmeno: 'TEST-Jan', odesilatel: 'test@example.com', zprava: 'TEST-zpráva' });
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0]).toMatchObject({ to: ['admin@example.com'], replyTo: { email: 'test@example.com', name: 'TEST-Jan' } });
    expect(t.email.sent[0].subject).not.toContain('[Neověřeno]');
  });

  it('T2 Turnstile nedostupný nebo nad 3 s: 200, objekt, e-mail [Neověřeno]', async () => {
    for (const ts of ['down', 'hang'] as const) {
      const t = prostredi({ ts });
      const zacatek = Date.now();
      const res = await t.posli(podani());
      expect(res.status).toBe(200);
      expect(Date.now() - zacatek).toBeLessThan(4000);
      expect(t.bucket.keys('podani/')).toHaveLength(1);
      expect(t.email.sent).toHaveLength(1);
      expect(t.email.sent[0].subject).toMatch(/^\[Neověřeno\] /);
    }
  }, 10000);

  it('T3 neplatný nebo chybějící token: totéž jako T2', async () => {
    for (const turnstile of ['spatny', '']) {
      const t = prostredi();
      const res = await t.posli(podani({ turnstile }));
      expect(res.status).toBe(200);
      const [key] = t.bucket.keys('podani/');
      expect(t.bucket.json(key).stav).toBe('neovereno');
      expect(t.email.sent[0].subject).toMatch(/^\[Neověřeno\] /);
    }
  });

  it('T4 vyplněná past je jen poznámka: s ověřeným Turnstile běžný e-mail, bez něj [Neověřeno]', async () => {
    const pole = { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST', fg_hp: 'x' };
    const t = prostredi();
    expect((await t.posli(podani({ pole }))).status).toBe(200);
    const [key] = t.bucket.keys('podani/');
    expect(key).toMatch(new RegExp(`^podani/priklad/${DEN}/`));
    expect(t.bucket.data.get(key)!.customMetadata).toMatchObject({ stav: 'overeno', email: 'ano', past: 'vyplnena' });
    expect(t.bucket.json(key)).toMatchObject({ stav: 'overeno', past: 'vyplnena' });
    expect(t.bucket.json(key).pole.fg_hp).toBeUndefined();
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].subject).toMatch(/^TEST-web: /);

    const n = prostredi();
    expect((await n.posli(podani({ pole, turnstile: '' }))).status).toBe(200);
    const [k2] = n.bucket.keys('podani/');
    expect(n.bucket.data.get(k2)!.customMetadata).toMatchObject({ stav: 'neovereno', email: 'ano', past: 'vyplnena' });
    expect(n.email.sent).toHaveLength(1);
    expect(n.email.sent[0].subject).toMatch(/^\[Neověřeno\] TEST-web: /);
    expect([...t.bucket.keys('podezrele/'), ...n.bucket.keys('podezrele/')]).toHaveLength(0);

    // Bez vyplněné pasti se poznámka nepřidá.
    const c = prostredi();
    await c.posli(podani());
    expect(c.bucket.data.get(c.bucket.keys('podani/')[0])!.customMetadata?.past).toBeUndefined();
  });

  it('T5 stejné ID dvakrát: stejná potvrzenka, 1 objekt, 1 e-mail', async () => {
    const t = prostredi();
    const id = ID();
    const a = await (await t.posli(podani({ id }))).json();
    const res = await t.posli(podani({ id }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(a);
    expect(t.bucket.keys('podani/')).toHaveLength(1);
    expect(t.email.sent).toHaveLength(1);
    // souběžné opakování: put s podmínkou vrátí null, také duplicita
    const id2 = ID();
    const [r1, r2] = await Promise.all([t.posli(podani({ id: id2 })), t.posli(podani({ id: id2 }))]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(t.bucket.keys('podani/')).toHaveLength(2);
    expect(t.email.sent).toHaveLength(2);
  });

  it('starý záznam bez otisku: stejný obsah lze potvrdit, odlišný obsah dostane 409', async () => {
    const t = prostredi();
    const id = ID();
    const klic = `${PREFIX}${id}.json`;
    const stary = {
      id, web: 'priklad', formular: 'contact', prijato_utc: '2026-11-28T09:00:00.000Z', prijato_praha: '2026-11-28 10:00:00',
      stav: 'overeno', turnstile: 'overeno', pole: { name: 'TEST-staré', email: 'test@example.com', message: 'TEST-starý text' }, stranka: 'https://example.com/kontakt',
    };
    t.bucket.data.set(klic, { body: JSON.stringify(stary), customMetadata: { stav: 'overeno', email: 'ano', formular: 'contact', prilohy: '0' } });
    const shoda = await t.posli(podani({ id, pole: stary.pole }));
    expect(shoda.status).toBe(200);
    const kolize = await t.posli(podani({ id, pole: { ...stary.pole, message: 'TEST-jiný text' } }));
    expect(kolize.status).toBe(409);
    expect(t.bucket.keys('podani/')).toEqual([klic]);
    expect(t.email.sent).toHaveLength(0);
  });

  it('T6 pošta selže: 200, objekt uložen, podání v souhrnu', async () => {
    const t = prostredi();
    t.email.fail = true;
    const res = await t.posli(podani());
    expect(res.status).toBe(200);
    expect(t.bucket.keys('podani/')).toHaveLength(1);
    t.email.fail = false;
    await souhrn(t.env, sites, DEN);
    expect(t.email.sent[0].text).toContain('TEST-Jan');
    expect(t.email.sent[0].text).toContain('TEST-web: ověřená 1');
  });

  it('T7 zápis do R2 selže nebo vyprší: 503, žádný e-mail', async () => {
    const t = prostredi();
    t.bucket.putMode = 'error';
    const res = await t.posli(podani());
    expect(res.status).toBe(503);
    expect(((await res.json()) as { email: string }).email).toBe('admin@example.com');
    expect(t.email.sent).toHaveLength(0);

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    t.bucket.putMode = 'hang';
    let zapisZacal!: () => void;
    const zahajeni = new Promise<void>((resolve) => { zapisZacal = resolve; });
    const put = t.bucket.put.bind(t.bucket);
    t.bucket.put = (...args) => {
      zapisZacal();
      return put(...args);
    };
    const p = t.posli(podani());
    await zahajeni;
    await vi.advanceTimersByTimeAsync(5001);
    expect((await p).status).toBe(503);
    expect(t.email.sent).toHaveLength(0);
  });

  it('T8 tělo nad 32 KiB bez Content-Length: 413, nic se neuloží', async () => {
    const t = prostredi();
    const kus = new TextEncoder().encode('x'.repeat(4096));
    let poslano = 0;
    const stream = new ReadableStream({
      pull(c) {
        if (poslano++ < 100) c.enqueue(kus);
        else c.close();
      },
    });
    const req = new Request('https://forms.example.com/s/priklad/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(req.headers.get('Content-Length')).toBeNull();
    const res = await t.posli(req);
    expect(res.status).toBe(413);
    expect(poslano).toBeLessThan(12);
    expect(t.bucket.keys()).toHaveLength(0);
    const typ = await t.posli(new Request('https://forms.example.com/s/priklad/contact', { method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': 'text/plain' }, body: 'x' }));
    expect(typ.status).toBe(415);
  });

  it.each([
    { bajtu: 32 * 1024, status: 200 },
    { bajtu: 32 * 1024 + 1, status: 413 },
  ])('T8 JSON bez Content-Length: $bajtu bajtů vrátí $status', async ({ bajtu, status }) => {
    const t = prostredi();
    const id = ID();
    const vzor = podani({ id });
    const json = JSON.stringify({ ...await vzor.json<Record<string, unknown>>(), test: 'ě' });
    const kodovani = new TextEncoder();
    // Mezery za platným JSONem vyplní tělo na přesnou hranici. „ě“ zabírá dva bajty.
    const bajty = kodovani.encode(json + ' '.repeat(bajtu - kodovani.encode(json).byteLength));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bajty.subarray(0, 16384));
        controller.enqueue(bajty.subarray(16384));
        controller.close();
      },
    });
    const req = new Request(vzor.url, { method: 'POST', headers: vzor.headers, body, duplex: 'half' } as RequestInit);
    expect(req.headers.has('Content-Length')).toBe(false);

    const res = await t.posli(req);
    expect(res.status).toBe(status);
    if (status === 200) {
      expect(await res.json()).toEqual({ potvrzenka: id.slice(0, 12) });
      expect(t.bucket.keys().filter((k) => !k.startsWith('limity/'))).toEqual([`${PREFIX}${id}.json`]);
      expect(t.email.sent).toHaveLength(1);
    } else {
      expect(t.bucket.keys()).toEqual([]);
      expect(t.email.sent).toEqual([]);
      expect(t.stav.tsVolani).toBe(0);
    }
  });

  it('T9 neznámé pole: uloží se bez něj', async () => {
    const t = prostredi();
    await t.posli(podani({ pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST', utok: 'x', __proto__x: 'y' } }));
    const [key] = t.bucket.keys();
    expect(Object.keys(t.bucket.json(key).pole).sort()).toEqual(['email', 'message', 'name']);
    expect(t.email.sent[0].text).not.toContain('utok');
  });

  it('T10 cizí Origin: 403 bez CORS', async () => {
    const t = prostredi();
    for (const origin of ['https://evil.example', 'http://example.com', '', 'https://odber.example.com']) {
      const res = await t.posli(podani({ origin }));
      expect(res.status).toBe(403);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
    expect(t.bucket.keys()).toHaveLength(0);
  });

  it('T11 201. e-mail dne a 21. neověřený: uloží se bez e-mailu, upozornění jen jednou', async () => {
    const t = prostredi();
    naplnit(t.bucket, PREFIX, 200, { stav: 'overeno', email: 'ano' });
    for (let i = 0; i < 2; i++) expect((await t.posli(podani())).status).toBe(200);
    const nove = t.bucket.keys(PREFIX).filter((k) => !k.includes('-0000-4000-'));
    expect(nove.map((k) => t.bucket.data.get(k)!.customMetadata.email)).toEqual(['limit', 'limit']);
    expect(t.email.sent.map((m) => m.to)).toEqual([['admin@example.com']]);
    expect(t.email.sent[0].subject).toContain('limit');
    expect(t.bucket.keys('limity/')).toContain(`limity/priklad/${DEN}`);

    const u = prostredi();
    naplnit(u.bucket, PREFIX, 20, { stav: 'neovereno', email: 'ano' });
    await u.posli(podani({ turnstile: '' }));
    await u.posli(podani({ turnstile: '' }));
    await u.posli(podani());
    const meta = u.bucket.keys(PREFIX).filter((k) => !k.includes('-0000-4000-')).map((k) => u.bucket.data.get(k)!.customMetadata);
    expect(meta.filter((m) => m.stav === 'neovereno').map((m) => m.email)).toEqual(['limit', 'limit']);
    expect(meta.filter((m) => m.stav === 'overeno').map((m) => m.email)).toEqual(['ano']);
    expect(u.email.sent.filter((m) => m.subject.includes('limit'))).toHaveLength(1);
    expect(u.email.sent.filter((m) => !m.subject.includes('limit'))).toHaveLength(1);
  });

  it.each([
    { stav: 'overeno', turnstile: 'platny', limit: 200 },
    { stav: 'neovereno', turnstile: '', limit: 20 },
  ])('T11 $stav: $limit. e-mail odejde, další podání zůstanou uložená a o půlnoci se limit obnoví', async ({ stav, turnstile, limit }) => {
    const t = prostredi({ now: Date.parse('2026-11-28T22:59:00Z') });
    t.bucket.pageSize = 7;
    naplnit(t.bucket, PREFIX, limit - 1, { stav, email: 'ano' });

    for (const posta of ['ano', 'limit', 'limit']) {
      const id = ID();
      const res = await t.posli(podani({ id, turnstile }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ potvrzenka: id.slice(0, 12) });
      expect(t.bucket.data.get(`${PREFIX}${id}.json`)?.customMetadata).toMatchObject({ stav, email: posta });
    }
    expect(t.email.sent.map((m) => m.subject)).toEqual([
      expect.stringMatching(stav === 'neovereno' ? /^\[Neověřeno\] TEST-web: Kontakt/ : /^TEST-web: Kontakt/),
      'Brána: TEST-web přes denní limit e-mailů',
    ]);
    expect(t.email.sent[1].to).toEqual(['admin@example.com']);
    expect(t.bucket.keys('limity/').filter((k) => !k.includes('/email/'))).toEqual([`limity/priklad/${DEN}`]);

    t.stav.now = Date.parse('2026-11-28T23:01:00Z');
    const id = ID();
    expect((await t.posli(podani({ id, turnstile }))).status).toBe(200);
    expect(t.bucket.data.get(`podani/priklad/2026-11-29/${id}.json`)?.customMetadata).toMatchObject({ stav, email: 'ano' });
    expect(t.email.sent).toHaveLength(3);
  });

  it('T12 ranní souhrn: správné počty a seznam, prázdný den jednou větou, jen v 7 h Praha', async () => {
    const t = prostredi({ now: Date.parse('2026-11-27T09:30:00Z') });
    await t.posli(podani());
    await t.posli(podani({ turnstile: '' }));
    await t.posli(podani({ pole: { name: 'TEST-bot', email: 'b@example.com', message: 'x', fg_hp: '1' } }));
    await t.posli(podani({ web: 'odber', form: 'growth-newsletter', origin: 'https://odber.example.com', pole: { email: 'n@example.com', subscription: 'Newsletter' } }));
    naplnit(t.bucket, 'podani/priklad/2026-11-27/', 1, { stav: 'overeno', email: 'limit', formular: 'contact', jmeno: 'TEST-Limit', cas: '2026-11-27T08:00:00Z' });
    t.email.sent = [];
    t.bucket.get = async () => {
      throw new Error('souhrn nesmí číst soubory');
    };

    expect(await ranniSouhrn(t.env, sites, Date.parse('2026-11-28T05:00:00Z'))).toBe(false); // zima: 6 h Praha
    expect(t.email.sent).toHaveLength(0);
    await ranniSouhrn(t.env, sites, Date.parse('2026-11-28T06:00:00Z')); // zima: 7 h Praha
    // Souhrn po webech: jen weby s podáním, každý ze svého odesílatele, jen na ADMIN_TO (klienti souhrn nedostávají).
    expect(t.email.sent).toHaveLength(2);
    const m = t.email.sent.find((x) => x.subject.startsWith('TEST-web'))!;
    const e = t.email.sent.find((x) => x.subject.startsWith('TEST-odběr'))!;
    expect([m.from, m.to, m.subject]).toEqual(['formulare@example.com', ['admin@example.com'], 'TEST-web: souhrn formulářů za 2026-11-27']);
    expect([e.from, e.to]).toEqual(['web@mail.odber.example.com', ['admin@example.com']]);
    expect(t.email.sent.every((x) => x.to.length === 1 && x.to[0] === 'admin@example.com')).toBe(true);
    expect(m.text).toContain('TEST-web: ověřená 3, neověřená 1, podezřelá 0, nad limit bez e-mailu 1');
    expect(m.text).not.toContain('TEST-spolek');
    expect(m.text).not.toContain('TEST-odběr');
    expect(e.text).toContain('TEST-odběr: ověřená 0, neověřená 1, podezřelá 0');
    expect(e.text).not.toContain('TEST-web');
    expect(m.text).toMatch(/- 10:30 contact \| TEST-Jan \| test@example.com \| Turnstile ověřeno\n {2}TEST-zpráva/);
    expect(m.text).toMatch(/TEST-Jan \| test@example.com \| Turnstile neověřeno\n/);
    expect(m.text).toContain('TEST-bot | b@example.com | Turnstile ověřeno | vyplněná past (nejspíš automatické vyplnění)');
    expect(m.html).toContain('vyplněná past (nejspíš automatické vyplnění)');
    expect(m.text).toContain('TEST-Limit | - | Turnstile ověřeno | bez e-mailu, nad limit');

    // Den bez podání: cron v 7 h proběhne, ale žádný e-mail neodejde.
    expect(await ranniSouhrn(t.env, sites, Date.parse('2026-07-15T05:00:00Z'))).toBe(true); // léto: 7 h Praha
    expect(t.email.sent).toHaveLength(2);
    expect(await souhrn(t.env, sites, '2026-11-26')).toBe(true);
    expect(t.email.sent).toHaveLength(2);

    t.bucket.pageSize = 2; // stránkování přes cursor
    await souhrn(t.env, sites, '2026-11-27');
    expect(t.email.sent.slice(2).find((x) => x.subject.startsWith('TEST-web'))!.text).toBe(m.text);
  });

  it('T13 neplatný e-mail v poli: e-mail týmu bez Reply-To', async () => {
    const t = prostredi();
    for (const email of ['neplatny', 'a@b', 'x@example.com\nBcc: y@example.com']) await t.posli(podani({ pole: { name: 'TEST', email, message: 'TEST' } }));
    expect(t.email.sent).toHaveLength(3);
    for (const m of t.email.sent) expect(m.replyTo).toBeUndefined();
  });

  it('T14 OPTIONS z povolené domény: 204 s CORS, POST projde, chyby mají CORS', async () => {
    const t = prostredi();
    const pre = await t.posli(new Request('https://forms.example.com/s/priklad/contact', { method: 'OPTIONS', headers: { Origin: 'https://www.example.com' } }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe('https://www.example.com');
    expect(pre.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
    expect(pre.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type');
    const res = await t.posli(podani({ origin: 'https://www.example.com' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://www.example.com');
    const chyba = await t.posli(podani({ pole: { email: 'x@example.com' } }));
    expect(chyba.status).toBe(422);
    expect(await chyba.json()).toMatchObject({ pole: ['name', 'message'] });
    expect(chyba.headers.get('Access-Control-Allow-Origin')).toBe('https://example.com');
    const dlouhe = await t.posli(podani({ pole: { name: 'x'.repeat(161), email: 'x@example.com', message: 'TEST' } }));
    expect(dlouhe.status).toBe(422);
    for (const [method, path] of [['GET', '/s/priklad/contact'], ['POST', '/admin'], ['POST', '/s/priklad/neni'], ['POST', '/s/priklad/contact/x']]) {
      const res404 = await t.posli(new Request('https://forms.example.com' + path, { method, headers: { Origin: 'https://example.com' } }));
      expect(res404.status).toBe(404);
      if (path.startsWith('/s/priklad/') && path.split('/').length === 4) expect(res404.headers.get('Access-Control-Allow-Origin')).toBe('https://example.com');
    }
    const cizi404 = await t.posli(new Request('https://forms.example.com/s/priklad/neni', { method: 'POST', headers: { Origin: 'https://evil.example' } }));
    expect(cizi404.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect((await t.posli(new Request('https://forms.example.com/zdravi'))).status).toBe(200);
  });

  it('T15 opakování stejného ID po půlnoci: stejná potvrzenka, nic nového', async () => {
    for (const past of [false, true]) {
      const t = prostredi({ now: Date.parse('2026-11-28T22:59:00Z') }); // 23:59 Praha
      const id = ID();
      const pole = { name: 'TEST', email: 'test@example.com', message: 'TEST', ...(past ? { fg_hp: '1' } : {}) };
      const a = await (await t.posli(podani({ id, pole }))).json();
      t.stav.now = Date.parse('2026-11-28T23:01:00Z'); // 00:01 Praha dalšího dne
      const res = await t.posli(podani({ id, pole }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(a);
      expect(t.bucket.keys('podani/')).toHaveLength(1);
      expect(t.bucket.keys('podezrele/')).toHaveLength(0);
      expect(t.email.sent).toHaveLength(1);
    }
  });

  it('T16 nad kvótou 1 000: ověřené 200 a uložené, neověřené (i s vyplněnou pastí) 503, jedno upozornění', async () => {
    const t = prostredi();
    naplnit(t.bucket, PREFIX, 1000, { stav: 'overeno', email: 'limit' });
    t.bucket.pageSize = 400;
    const ok = await t.posli(podani());
    expect(ok.status).toBe(200);
    for (const r of [podani({ turnstile: '' }), podani({ turnstile: '', pole: { name: 'b', email: 'b@example.com', message: 'x', fg_hp: '1' } }), podani({ turnstile: '' })]) {
      const res = await t.posli(r);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { chyba: string }).chyba).toBe('Formulář je dočasně přetížený, napište nám prosím na admin@example.com');
    }
    expect(t.bucket.keys(PREFIX)).toHaveLength(1001);
    expect(t.bucket.keys('podezrele/')).toHaveLength(0);
    const upozorneni = t.email.sent.filter((m) => m.subject.includes('kvótu'));
    expect(upozorneni).toHaveLength(1);
    expect(upozorneni[0].to).toEqual(['admin@example.com']);
    // kvóta i e-mailový limit tentýž den: jedna značka limity/{web}/{den}, jedno upozornění denně
    const u = prostredi();
    naplnit(u.bucket, PREFIX, 1000, { stav: 'overeno', email: 'ano' });
    await u.posli(podani());
    await u.posli(podani({ turnstile: '' }));
    expect(u.bucket.keys('limity/')).toContain(`limity/priklad/${DEN}`);
    expect(u.email.sent.filter((m) => m.to[0] === 'admin@example.com')).toHaveLength(1);
  });

  it('T11 souběh různých ID nepřekročí denní limit 200 e-mailů', async () => {
    const t = prostredi();
    naplnit(t.bucket, PREFIX, 199, { stav: 'overeno', email: 'ano' });
    const odpovedi = await Promise.all(Array.from({ length: 8 }, () => t.posli(podani())));
    expect(odpovedi.map((r) => r.status)).toEqual(Array(8).fill(200));
    const noveKlice = t.bucket.keys(PREFIX).filter((k) => !k.includes('-0000-4000-'));
    const noveMeta = noveKlice.map((k) => t.bucket.data.get(k)!.customMetadata);
    expect(noveMeta.filter((m) => m.email === 'ano')).toHaveLength(1);
    expect(noveMeta.filter((m) => m.email === 'limit')).toHaveLength(7);
    expect(t.bucket.keys(`limity/priklad/${DEN}/email/celkem/`)).toHaveLength(1);
    expect(t.email.sent.filter((m) => !m.subject.startsWith('Brána:'))).toHaveLength(1);
  });

  it('T11 souběh různých ID nepřekročí limit 20 neověřených e-mailů', async () => {
    const t = prostredi({ ts: 'invalid' });
    naplnit(t.bucket, PREFIX, 19, { stav: 'neovereno', email: 'ano' });
    const odpovedi = await Promise.all(Array.from({ length: 6 }, () => t.posli(podani({ turnstile: '' }))));
    expect(odpovedi.map((r) => r.status)).toEqual(Array(6).fill(200));
    const noveKlice = t.bucket.keys(PREFIX).filter((k) => !k.includes('-0000-4000-'));
    const noveMeta = noveKlice.map((k) => t.bucket.data.get(k)!.customMetadata);
    expect(noveMeta.filter((m) => m.stav === 'neovereno' && m.email === 'ano')).toHaveLength(1);
    expect(noveMeta.filter((m) => m.stav === 'neovereno' && m.email === 'limit')).toHaveLength(5);
    expect(t.bucket.keys(`limity/priklad/${DEN}/email/neovereno/`)).toHaveLength(1);
    expect(t.email.sent.filter((m) => m.subject.startsWith('[Neověřeno]')).length).toBe(1);
  });

  it('PRAVIDLA 1: každý formulář registru projde ověřený i při výpadku Turnstile', async () => {
    let pocet = 0;
    for (const site of sites)
      for (const [form, def] of Object.entries(site.forms))
        for (const ts of ['ok', 'down'] as const) {
          const t = prostredi({ ts });
          t.stav.tsHost = site.hosts[0];
          const pole = Object.fromEntries(
            Object.entries(def.fields).filter(([, f]) => f.required).map(([k, f]) => [k, f.type === 'email' ? 'test@example.com' : f.type === 'consent' ? 'ano' : 'TEST-' + k]),
          );
          const res = await t.posli(podani({ web: site.id, form, origin: `https://${site.hosts[0]}`, pole }));
          expect(res.status, `${site.id}/${form}/${ts}`).toBe(200);
          const [key] = t.bucket.keys(`podani/${site.id}/`);
          expect(t.bucket.json(key)).toMatchObject({ formular: form, stav: ts === 'ok' ? 'overeno' : 'neovereno', pole });
          expect(t.email.tymu).toHaveLength(1);
          expect(t.email.sent[0].to).toEqual([site.team, ...(site.kopie || [])]);
          expect(t.email.sent[0].subject.startsWith('[Neověřeno]')).toBe(ts === 'down');
          pocet++;
        }
    expect(pocet).toBe(28);
  });

  it('pole: ořez, NFC a řídicí znaky pryč, text víceřádkový', async () => {
    const t = prostredi();
    const ch = String.fromCharCode;
    const rozlozene = 'R' + 'a' + ch(0x30c) + 'dek';
    const crlf = ch(13, 10);
    await t.posli(podani({ pole: { name: '  TEST-Jan' + ch(7) + ' ', email: 'test@example.com', message: rozlozene + ' 1' + crlf + rozlozene + ' 2' + ch(0x2028) + 'x' + ch(0) } }));
    const [key] = t.bucket.keys();
    const r = 'R' + ch(0x1ce) + 'dek';
    expect(t.bucket.json(key).pole).toEqual({ name: 'TEST-Jan', email: 'test@example.com', message: r + ' 1' + ch(10) + r + ' 2x' });
    expect(t.bucket.json(key).pole.message.normalize('NFC')).toBe(t.bucket.json(key).pole.message);
  });
});
