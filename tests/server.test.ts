import type { Pool } from 'pg';
import { provozDatabaze } from '../src/beh/databaze';
import { postgres } from '../src/uloziste/postgres';
import { FakeR2, FakeEmail } from './fakes';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { casovac, ipNavstevnika, overWeb, server } from '../src/beh/server';
import { web, vstup } from './databaze';

const hlavicky = { Origin: 'https://example.com', 'Content-Type': 'application/json' };
const a = vstup();
const data = JSON.stringify({ id: a.podani.id, pole: a.podani.pole, turnstile: 'TEST' });
let stop: (() => Promise<void>) | undefined;
afterEach(async () => { vi.useRealTimers(); await stop?.(); stop = undefined; });

async function spust(volby: Parameters<typeof server>[2] = {}, cekej = Promise.resolve(), po = Promise.resolve()) {
  const zaznamy: string[] = [];
  const s = server(web, {
    cron: async () => {},
    async prijmi(v, p, ctx) {
      zaznamy.push(p.podani.stav);
      await cekej;
      ctx.waitUntil(po);
      return v.odpoved(200, { potvrzenka: v.id.slice(0, 12) });
    },
  }, volby);
  stop = s.ukonci;
  s.http.listen(0, '127.0.0.1');
  await once(s.http, 'listening');
  const url = 'http://127.0.0.1:' + (s.http.address() as AddressInfo).port;
  const cesta = url + '/s/test/kontakt';
  const posli = (ip = '192.0.2.1', body = data) => fetch(cesta, { method: 'POST', headers: { ...hlavicky, 'X-Forwarded-For': ip }, body });
  return { posli, zaznamy, url, cesta, ukonci: s.ukonci };
}

it('zdraví, příjem bez ověřovače a limit i při změně podvržené hlavičky', async () => {
  const t = await spust({ limit: 1 });
  expect(await (await fetch(t.url + '/zdravi')).json()).toEqual({ ok: true });
  const r = await t.posli();
  expect(r.status).toBe(200);
  expect(r.headers.get('access-control-allow-origin')).toBe('https://example.com');
  expect(await r.json()).toEqual({ potvrzenka: a.podani.id.slice(0, 12) });
  expect((await t.posli('192.0.2.2')).status).toBe(429);
  expect(t.zaznamy).toEqual(['neovereno']);
});

it('jen explicitní proxy může připojit poslední adresu, různé zápisy jedné IP nesčítají limity', async () => {
  expect(ipNavstevnika('::ffff:127.0.0.1', '192.0.2.3, 192.0.2.4', '127.0.0.1')).toBe('192.0.2.4');
  expect(ipNavstevnika('127.0.0.1', 'TEST', '127.0.0.1')).toBe('127.0.0.1');
  const t = await spust({ proxy: '127.0.0.1', limit: 1 });
  expect((await t.posli('2001:db8::1')).status).toBe(200);
  expect((await t.posli('2001:0db8::1')).status).toBe(429);
  expect((await t.posli()).status).toBe(200);
});

function proud(cesta: string, konec: boolean) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(cesta, { method: 'POST', headers: hlavicky }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write('TEST');
    if (konec) req.end('x'.repeat(32768));
  });
}
it('limit sdílí celá IPv6 /64, sousední síť a IPv4 mají vlastní počty', async () => {
  const t = await spust({ proxy: '127.0.0.1', limit: 1 });
  expect((await t.posli('2001:db8::1')).status).toBe(200);
  expect((await t.posli('2001:0db8:0:0:ffff:ffff:ffff:ffff')).status).toBe(429);
  expect((await t.posli('2001:db8:0:1::1')).status).toBe(200);
  expect((await t.posli('::ffff:c000:201')).status).toBe(200);
  expect((await t.posli('192.0.2.1')).status).toBe(429);
  expect((await t.posli('192.0.2.2')).status).toBe(200);
  expect(ipNavstevnika('2001:db8::2', '192.0.2.1', '2001:db8::1')).toBe('2001:db8::2');
});

it('Compose zkouší zdraví brány rychleji během startu a heslo SMTP nechá jen bráně', async () => {
  const yaml = await readFile('compose.yaml', 'utf8');
  const [pred, sluzby] = yaml.split('\n  brana:');
  const [brana, zaloha] = sluzby.split('\n  zaloha:');
  const zdravi = brana.split('healthcheck:')[1];
  expect(zdravi).toMatch(/start_period: [1-9]\d+s/);
  expect(zdravi).toMatch(/start_interval: [1-5]s/);
  expect(brana).toContain('HLIDAT_ZALOHY');
  expect(brana).toContain(':/zalohy:ro');
  expect(pred + zaloha).not.toContain('SMTP_');
});

it('pevný limit těla s délkou i po částech, nedokončené tělo vyprší', async () => {
  const t = await spust({ lhuta: 250 });
  expect((await t.posli('192.0.2.1', 'x'.repeat(32769))).status).toBe(413);
  expect(await proud(t.cesta, true)).toBe(413);
  expect(await proud(t.cesta, false)).toBe(408);
  expect(t.zaznamy).toEqual([]);
});

it('ukončení počká na odpověď i později přidanou práci po ní', async () => {
  let pust!: () => void, dokoncit!: () => void;
  const t = await spust({}, new Promise<void>(r => { pust = r; }), new Promise<void>(r => { dokoncit = r; }));
  const r = t.posli();
  await vi.waitFor(() => expect(t.zaznamy).toHaveLength(1));
  let hotovo = false;
  const konec = t.ukonci().then(() => { hotovo = true; });
  pust();
  expect((await r).status).toBe(200);
  expect(hotovo).toBe(false);
  dokoncit();
  await konec;
});

it('první údržba proběhne do minuty, další až za deset minut od dokončení', async () => {
  vi.useFakeTimers();
  const prace = vi.fn(async () => {});
  const konec = casovac(prace);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(prace).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(539_999);
  expect(prace).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_001);
  expect(prace).toHaveBeenCalledTimes(2);
  await konec();
});

it('časovač se nepřekryje a po ukončení se znovu nenaplánuje', async () => {
  vi.useFakeTimers();
  let pust!: () => void, pocet = 0;
  const konec = casovac(async () => { pocet++; await new Promise<void>(r => { pust = r; }); }, 50);
  await vi.advanceTimersByTimeAsync(500);
  expect(pocet).toBe(1);
  const ceka = konec();
  pust();
  await ceka;
  await vi.advanceTimersByTimeAsync(500);
  expect(pocet).toBe(1);
});

it('neplatná konfigurace nesmí oslabit původ ani limit těla', () => {
  expect(() => overWeb(web)).not.toThrow();
  expect(() => overWeb({ ...web, hosts: 'example.com' as unknown as string[] })).toThrow();
  for (const mb of [NaN, -1, Infinity, undefined, '5']) {
    const kontakt = { ...web.forms.kontakt, files: { pole: ['soubor'], max: 1, mb: mb as number } };
    expect(() => overWeb({ ...web, forms: { kontakt } })).toThrow();
  }
});

it('při nedostupné databázi vede HTTP potvrzenka k nouzovému textu a opakování neduplikuje kopii', async () => {
  const BUCKET = new FakeR2(), EMAIL = new FakeEmail();
  const sql = { query: async () => { throw Error('TEST-výpadek'); } } as unknown as Pool;
  const db = postgres(sql, BUCKET, web);
  const provoz = provozDatabaze(db, web, { BUCKET, EMAIL, ADMIN_TO: 'admin@example.com' },
    async () => { throw Error('TEST-bez-sítě'); }, Date.now);
  const s = server(web, provoz);
  stop = s.ukonci;
  s.http.listen(0, '127.0.0.1');
  await once(s.http, 'listening');
  const cesta = 'http://127.0.0.1:' + (s.http.address() as AddressInfo).port + '/s/test/kontakt';
  for (let i = 0; i < 2; i++) {
    const r = await fetch(cesta, { method: 'POST', headers: hlavicky, body: data });
    expect(await r.json()).toEqual({ potvrzenka: a.podani.id.slice(0, 12) });
  }
  await s.ukonci();
  const k = 'nouzove/test/ceka/' + a.podani.id;
  expect(BUCKET.keys('nouzove/test/ceka/')).toEqual([k]);
  expect(BUCKET.json(k).podani).toMatchObject({ pole: a.podani.pole, stav: 'neovereno', cesta: 'zaloha' });
  expect(EMAIL.sent.map(m => m.to)).toEqual([['admin@example.com']]);
});
