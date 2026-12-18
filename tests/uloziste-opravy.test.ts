import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { cron, handle } from '../src/beh/worker';
import { sha256 } from '../src/jadro/prilohy';
import { d1 } from '../src/uloziste/d1';
import { preved } from '../src/uloziste/prevod';
import { fronta } from '../src/uloziste/ukoly-postgres';
import { ted, vstup, web } from './databaze';
import { FakeD1, GS_HMAC, GS_URL, prostredi } from './fakes';

afterEach(() => vi.useRealTimers());
const rano = ted - 3600_000;
function priprav(rezim: string, site = web) {
  const t = prostredi({ sites: [site], now: rano, zaloha: true });
  const sql = new FakeD1('migrations-web/0001_podani.sql');
  Object.assign(t.env, { DB_TEST: sql, TS_TEST: 'TEST', GS_TEST_URL: GS_URL, GS_TEST_HMAC: GS_HMAC, PRECHOD_TEST: rezim });
  const d = { sites: [site], now: () => t.stav.now, fetch: t.fetch, cekej: async () => {} };
  return { ...t, d, sql, davka: () => cron(t.env, d), tym: () => t.email.sent.filter(m => m.to.includes(web.team)),
    potvrzeni: () => t.email.sent.filter(m => m.subject === 'TEST-potvrzení') };
}

function dotaz(id = crypto.randomUUID(), overeno = true, soubor = false, email = 'test@example.com') {
  const data = JSON.stringify({ id, turnstile: overeno ? 'platny' : '', pole: { email, message: 'TEST' } });
  const fd = new FormData();
  fd.set('data', data);
  if (soubor) fd.set('soubor', new File(['%PDF-TEST'], 'TEST.pdf'));
  return new Request('https://example.com/s/test/kontakt', { method: 'POST',
    headers: { Origin: 'https://example.com', ...(!soubor ? { 'Content-Type': 'application/json' } : {}) },
    body: soubor ? fd : data });
}

const jenTym = { ...web, tabulka: undefined, potvrzeni: undefined, limity: { emaily: 1, neoverene: 1 } };
for (const rezim of ['stare', 'dvoji-stare']) {
  for (const cesta of ['příjem', 'příjem s přílohou', 'cron', 'cron nad ceka']) for (const kdy of ['před', 'po']) {
    it(`${rezim} ${cesta} – výpadek ${kdy === 'před' ? 'před každým zápisem' : 'po každém zápisu'} R2, jediný e-mail a čitelná metadata`, async () => {
      async function pokus(poradi: number) {
        const t = priprav(rezim, jenTym), id = crypto.randomUUID();
        const soubor = cesta === 'příjem s přílohou';
        const opakuj = () => t.posli(dotaz(id, soubor, soubor));
        if (cesta === 'cron') {
          t.bucket.vypadek = true;
          expect((await t.posli(dotaz(id, false))).status).toBe(200);
          t.bucket.vypadek = false;
        }
        if (cesta === 'cron nad ceka') {
          const puvodni = t.bucket.put.bind(t.bucket);
          t.bucket.put = async (k, ...a) => {
            if (k.startsWith('limity/test/email/')) throw Error('TEST');
            return puvodni(k, ...a);
          };
          expect((await opakuj()).status).toBe(503);
          t.bucket.put = puvodni;
          t.stav.now += 600_000;
        }
        let pocet = 0;
        const verze: { k: string; telo: string; meta: Record<string, string>; odeslano: number }[] = [];
        const put = t.bucket.put.bind(t.bucket);
        t.bucket.put = async (k, b, o) => {
          const chyba = ++pocet === poradi;
          if (chyba && kdy === 'před') throw Error('TEST');
          const r = await put(k, b, o);
          if (r && k.startsWith('podani/')) verze.push({ k, telo: String(b), meta: r.customMetadata!, odeslano: t.tym().length });
          if (chyba) throw Error('TEST');
          return r;
        };
        if (cesta.startsWith('cron')) await t.davka();
        else await opakuj();
        t.bucket.put = put;
        expect(pocet).toBeGreaterThanOrEqual(poradi);
        for (const v of verze) {
          const r = await preved('test', v.k, new TextEncoder().encode(v.telo), v.meta, async k => {
            const f = (await t.bucket.get(k))!;
            return { otisk: await sha256(await f.arrayBuffer()), bajtu: f.size };
          });
          expect(['ano', 'ne', 'ceka', 'limit']).toContain(r.email);
          if (r.email === 'ano') expect(v.odeslano).toBe(1);
        }
        for (let i = 0; i < 3; i++) { t.stav.now += 600_000; await t.davka(); }
        expect(t.tym().length, 'zápis ' + poradi).toBe(1);
        await Promise.all([opakuj(), opakuj(), t.davka()]);
        expect(t.tym().length).toBe(1);
        expect(t.bucket.keys('podani/')).toHaveLength(1);
        expect(t.bucket.obj(t.bucket.keys('podani/')[0]).customMetadata?.email).toBe('ano');
        return pocet;
      }
      const zapisu = await pokus(0);
      for (let i = 1; i <= zapisu; i++) await pokus(i);
    });
  }

  it(`${rezim} – opakování během odesílání nepřevezme živý pokus`, async () => {
    const t = priprav(rezim, jenTym), id = crypto.randomUUID();
    const posli = t.email.send.bind(t.email);
    let pokusu = 0;
    t.email.send = async m => {
      if (++pokusu === 1) await t.posli(dotaz(id));
      return posli(m);
    };
    await t.posli(dotaz(id));
    expect(pokusu).toBe(1);
    expect(t.tym()).toHaveLength(1);
  });

  it(`${rezim} – odmítnutí poštou ponechá úkol cronu, souběh jej odešle jednou`, async () => {
    const t = priprav(rezim, jenTym), id = crypto.randomUUID();
    t.email.fail = true;
    await t.posli(dotaz(id));
    t.email.fail = false;
    t.stav.now += 600_000;
    await Promise.all([t.davka(), t.davka(), t.posli(dotaz(id))]);
    expect(t.tym()).toHaveLength(1);
  });

  it(`${rezim} – trvale odmítaný e-mail má strop pokusů a jedno upozornění správci`, async () => {
    const t = priprav(rezim, jenTym), id = crypto.randomUUID();
    const send = t.email.send.bind(t.email);
    let pokusu = 0;
    t.email.send = async (m: never) => {
      if ((m as { to: string[] }).to[0] !== web.team) return send(m);
      pokusu++;
      throw Error('TEST');
    };
    await t.posli(dotaz(id));
    for (let i = 0; i < 3 * 144; i++) { t.stav.now += 600_000; await t.davka(); }
    expect(pokusu).toBe(9);
    expect(t.email.sent).toHaveLength(1);
    expect([...t.bucket.data].find(([k]) => k.startsWith('podani/'))![1].customMetadata?.email).toBe('ne');
  }, 60_000);

  it(`${rezim} – po pádu vlastníka převezme cron opuštěný pokus`, async () => {
    const t = priprav(rezim, jenTym), id = crypto.randomUUID();
    const send = t.email.send.bind(t.email);
    t.email.send = () => new Promise<never>(() => {});
    await handle(dotaz(id), t.env, { waitUntil() {} }, t.d);
    t.email.send = send;
    await t.posli(dotaz(id));
    expect(t.tym()).toHaveLength(0);
    t.stav.now += 600_000;
    await Promise.all([t.davka(), t.davka(), t.posli(dotaz(id))]);
    expect(t.tym()).toHaveLength(1);
  });
}

it.each(['nove', 'dvoji-nove'])('%s – cizí UUID zastaví i nouzový zápis a upozorní správce', async rezim => {
  const t = priprav(rezim);
  await t.davka();
  await t.bucket.put('totoznost/test', 'TEST-cizi');
  const zapis = vi.spyOn(t.bucket, 'put');
  for (let i = 0; i < 2; i++) expect((await t.posli(dotaz(undefined, true, true))).status).toBe(503);
  expect(t.bucket.keys().filter(k => /^(podani|prilohy|nouzove)\//.test(k))).toHaveLength(0);
  expect(t.sql.db.prepare('SELECT id FROM podani').all()).toHaveLength(0);
  expect(t.email.sent.filter(m => m.to.includes(t.env.ADMIN_TO))).toHaveLength(1);
  expect(zapis).not.toHaveBeenCalled();
});

it('ověření dvojice platí jen 30 sekund a jen pro stejnou vazbu R2', async () => {
  vi.useFakeTimers({ now: rano });
  const t = priprav('nove', jenTym);
  const cteni = vi.spyOn(t.bucket, 'get');
  await t.posli(dotaz());
  await t.posli(dotaz());
  expect(cteni.mock.calls.filter(([k]) => k === 'totoznost/test')).toHaveLength(1);
  const puvodni = t.env.BUCKET;
  t.env.BUCKET = prostredi().env.BUCKET;
  expect((await t.posli(dotaz())).status).toBe(503);
  t.env.BUCKET = puvodni;
  expect((await t.posli(dotaz())).status).toBe(200);
  await t.bucket.put('totoznost/test', 'TEST-cizi');
  vi.setSystemTime(rano + 30_001);
  expect((await t.posli(dotaz())).status).toBe(503);
});

it('D1 – po lhůtě už načtená příloha neodešle e-mail', async () => {
  const t = priprav('dvoji-nove', jenTym);
  await t.davka();
  vi.useFakeTimers({ now: rano });
  const put = t.bucket.put.bind(t.bucket), get = t.bucket.get.bind(t.bucket);
  t.bucket.put = async (k, ...a) => {
    if (k.startsWith('limity/test/email/')) await new Promise(r => setTimeout(r, 8000));
    return put(k, ...a);
  };
  t.bucket.get = async k => {
    if (k.startsWith('prilohy/')) await new Promise(r => setTimeout(r, 9000));
    return get(k);
  };
  let zahaj!: () => void;
  const zacatek = new Promise<void>(r => { zahaj = r; });
  const ceka: Promise<unknown>[] = [];
  const odpoved = handle(dotaz(undefined, true, true), t.env, { waitUntil(p) { ceka.push(p); zahaj(); } }, t.d);
  await zacatek;
  await vi.advanceTimersByTimeAsync(20_000);
  await Promise.all([odpoved, ...ceka]);
  expect(t.tym()).toHaveLength(0);
  t.bucket.put = put;
  t.bucket.get = get;
  t.stav.now += 700_000;
  await t.davka();
  expect(t.tym()).toHaveLength(1);
});

it('cizí značka R2 nenahradí potvrzení ani týmovou přílohu', async () => {
  const t = priprav('dvoji-nove'), id = crypto.randomUUID();
  await t.davka();
  const put = t.bucket.put.bind(t.bucket);
  t.bucket.put = async (k, ...a) => {
    if (k.startsWith('podani/') || k.startsWith('limity/test/email/')) throw Error('TEST');
    return put(k, ...a);
  };
  await t.posli(dotaz(id, true, true));
  t.bucket.put = put;
  t.env.PRECHOD_TEST = 'dvoji-stare';
  await t.posli(dotaz(id, false, true));
  expect(t.tym()).toHaveLength(1);
  t.stav.now += 700_000;
  await t.davka();
  await t.davka();
  expect(t.potvrzeni()).toHaveLength(1);
  expect(t.tym().filter(m => m.attachments?.length)).toHaveLength(1);
  expect(t.stav.gsVolani).toHaveLength(1);
  expect(t.sql.db.prepare("SELECT druh FROM ukoly WHERE stav = 'hotovo'").all()).toHaveLength(3);
});

it('potvrzení po pozdním získání značky počká na nový pokus', async () => {
  const t = priprav('dvoji-nove');
  vi.useFakeTimers({ now: rano });
  let zahaj!: () => void;
  const zacatek = new Promise<void>(r => { zahaj = r; });
  const put = t.bucket.put.bind(t.bucket);
  t.bucket.put = async (k, ...a) => {
    if (k.includes('/potvrzeni/')) {
      t.bucket.put = put;
      zahaj();
      await new Promise(r => setTimeout(r, 16_000));
    }
    return put(k, ...a);
  };
  const prijem = t.posli(dotaz());
  await zacatek;
  await vi.advanceTimersByTimeAsync(17_000);
  expect((await prijem).status).toBe(200);
  expect(t.potvrzeni()).toHaveLength(0);
  t.stav.now += 700_000;
  await t.davka();
  expect(t.potvrzeni()).toHaveLength(1);
  expect(t.tym()).toHaveLength(1);
});

it('návrat do R2 zachová limit týmu, neověřených i potvrzení na web a adresu', async () => {
  const t = priprav('dvoji-nove', { ...web, limity: { neoverene: 1, emaily: 3, potvrzeni: 2, naAdresu: 1 } });
  await t.posli(dotaz(undefined, false));
  await t.posli(dotaz());
  t.env.PRECHOD_TEST = 'dvoji-stare';
  await t.posli(dotaz(undefined, false));
  expect(t.tym()).toHaveLength(2);
  await t.posli(dotaz());
  expect(t.potvrzeni()).toHaveLength(1);
  for (const a of ['a', 'b']) await t.posli(dotaz(undefined, true, false, a + '@example.com'));
  expect(t.tym()).toHaveLength(3);
  expect(t.potvrzeni()).toHaveLength(2);
});

it('automatická kopie po 1095 dnech neobnoví smazané podání', async () => {
  const t = priprav('dvoji-stare');
  await t.posli(dotaz());
  expect(t.sql.db.prepare('SELECT id FROM podani').all()).toHaveLength(1);
  t.stav.now += 1095 * 86_400_000;
  await t.davka();
  expect(t.sql.db.prepare('SELECT id FROM podani').all()).toHaveLength(0);
  expect(t.bucket.keys('podani/')).toHaveLength(1);
});

it('D1 – druhé zabrání a další pokus vycházejí z aktuálního času', async () => {
  const t = priprav('nove');
  const db = d1(t.sql as never, t.env.BUCKET, web, t.d.now);
  for (let i = 0; i < 2; i++) await db.prijmi({ ...vstup('overeno', rano), ukoly: ['tym'] });
  const konce: number[] = [];
  await db.odbav(rano, async () => {
    konce.push(Number(t.sql.db.prepare('SELECT dalsi_pokus FROM ukoly WHERE zabrano IS NOT NULL').get()!.dalsi_pokus));
    t.stav.now += 5000;
    return false;
  });
  expect(konce).toEqual([rano + 180_000, rano + 185_000]);
  expect(t.sql.db.prepare('SELECT max(dalsi_pokus) AS cas FROM ukoly').get()?.cas).toBe(rano + 610_000);
});

it('PostgreSQL – druhé zabrání a další pokus vycházejí z aktuálního času', async () => {
  vi.useFakeTimers({ now: rano });
  const konce: number[] = [], dalsi: number[] = [];
  const c = { on() {}, off() {}, release() {}, async query(sql: string, args: number[]) {
    if (sql.includes('FOR UPDATE') && konce.length < 2) return { rows: [{ podani_id: 'TEST', druh: 'tym', pokusy: 0 }] };
    if (sql.includes('pokusy=pokusy+1')) konce.push(args[3]);
    if (sql.includes('SELECT id,formular')) return { rows: [{ prijato: rano, pole: '{}', odmitnute: '[]', zapis: 'TEST' }] };
    if (sql.includes('WITH zmena')) dalsi.push(args[1]);
    return { rows: [] };
  } };
  const f = fronta({ connect: async () => c, query: c.query } as unknown as Pool, web.id);
  await f.odbav(rano, async () => { vi.setSystemTime(Date.now() + 5000); return false; });
  expect(konce).toEqual([rano + 180_000, rano + 185_000]);
  expect(dalsi).toEqual([rano + 605_000, rano + 610_000]);
});

it('poslední místa pro neověřené přílohy získají jen dva požadavky, text všechny', async () => {
  const t = priprav('stare', { ...web, limity: { prilohy: 2 } });
  const odpovedi = await Promise.all(Array.from({ length: 6 }, () => t.posli(dotaz(undefined, false, true))));
  expect(odpovedi.every(r => r.status === 200)).toBe(true);
  expect(t.bucket.keys('podani/')).toHaveLength(6);
  expect(t.bucket.keys('prilohy/')).toHaveLength(2);
  const tela = await Promise.all(odpovedi.map(r => r.json() as Promise<{ odmitnuto?: unknown[] }>));
  expect(tela.filter(r => r.odmitnuto?.length === 1)).toHaveLength(4);
});

it('povýšení během neúspěšného odesílání nepřijde o poslední rezervaci', async () => {
  const t = priprav('stare', jenTym), id = crypto.randomUUID();
  const put = t.bucket.put.bind(t.bucket);
  let uvolni!: () => void, zacal!: () => void;
  const cekani = new Promise<void>(r => { uvolni = r; });
  const zacatek = new Promise<void>(r => { zacal = r; });
  const send = t.email.send.bind(t.email);
  t.email.send = async m => {
    if (!m.to.includes(web.team)) return send(m);
    zacal();
    await cekani;
    throw Error('TEST');
  };
  let prvni!: Promise<Response>;
  t.bucket.put = async (k, ...a) => {
    if (k.startsWith('podani/')) {
      t.bucket.put = put;
      prvni = t.posli(dotaz(id, false, true));
      await zacatek;
    }
    return put(k, ...a);
  };
  expect((await handle(dotaz(id, true, true), t.env, { waitUntil() {} }, t.d)).status).toBe(200);
  uvolni();
  await prvni;
  t.email.send = send;
  t.stav.now += 600_000;
  await t.davka();
  expect(t.tym()).toHaveLength(1);
  expect(t.tym()[0].attachments).toHaveLength(1);
});
