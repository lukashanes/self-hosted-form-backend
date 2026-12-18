import { texty } from '../jadro/texty';
import { VYCHOZI_LIMITY } from '../jadro/limity';
import { lstat, readdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP, SocketAddress } from 'node:net';
import { join } from 'node:path';
import { den } from '../jadro/cas';
import { pripravPodani, type Overeni } from '../jadro/podani';
import type { Site } from '../jadro/typy';
import { prectiVstup } from '../jadro/vstup';
import { upozorni } from '../posta/cloudflare';
import type { provozDatabaze } from './databaze';
import type { Provoz } from './env';

export async function hlidejZalohy(adresar: string | undefined, env: Provoz, site: Site, ted: number) {
  if (!adresar) return;
  const mez = ted - 26 * 3_600_000;
  const t = texty(site);
  let zprava = t.zalohaChybi;
  try {
    const { slozkaZaloh, overZalohu } = await import('../../nastroje/zalohuj');
    const { slozka, uuid } = await slozkaZaloh(adresar, env.BUCKET, site.id);
    const dny = (await readdir(slozka, { withFileTypes: true }).catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return [];
    }))
      .filter(f => f.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(f.name)).map(f => f.name);
    const posledni = dny.sort().at(-1);
    if (posledni) {
      const dir = join(slozka, posledni);
      await overZalohu(dir, site.id, uuid);
      if ((await readdir(dir)).includes('chybi.txt')) zprava = t.zalohaNeuplna;
      else if ((await lstat(dir)).mtimeMs >= mez) return;
    } else {
      // Při prvním spuštění počítáme lhůtu od založení webu. Restart ji neprodlouží.
      const vznik = await env.BUCKET.head('totoznost/' + site.id);
      if (vznik && vznik.uploaded.getTime() >= mez) return;
    }
  } catch { zprava = t.zalohaAdresar; }
  await upozorni(env, site.from, `limity/${site.id}/${den(ted)}/d1-zaloha`, `${t.brana}: ${site.title} – ${t.kontrolaZaloh}`,
    zprava + ' ' + t.zalohaPostup);
}

export { overWeb } from '../jadro/nastaveni';

function ip(s: string) {
  if (s.includes('%') || !isIP(s)) return '';
  if (isIP(s) === 4) return s;
  return new SocketAddress({ address: s, family: 'ipv6' }).address.replace(/^::ffff:(?=\d+\.)/, '');
}

export function ipNavstevnika(peer: string, xff?: string, proxy?: string) {
  const adresa = ip(peer);
  if (!proxy || !adresa || ip(proxy) !== adresa) return adresa;
  return ip(xff?.split(',').at(-1)?.trim() ?? '') || adresa;
}

// Důvěru k proxy ověřujeme podle celé IP. Teprve limit sdílí první čtyři skupiny IPv6.
function klicLimitu(adresa: string) {
  if (!adresa.includes(':')) return adresa;
  const [leva, prava] = adresa.split('::');
  const zacatek = leva ? leva.split(':') : [];
  const konec = prava ? prava.split(':') : [];
  return [...zacatek, ...Array(8 - zacatek.length - konec.length).fill('0'), ...konec].slice(0, 4).join(':');
}

export function casovac(prace: () => Promise<void>, ms = 600_000) {
  let konec = false, bezi: Promise<void> | undefined;
  let budik = setTimeout(spust, Math.min(ms, 30_000));
  function spust() {
    bezi = prace().catch(() => console.warn('udrzba-selhala')).finally(() => {
      if (!konec) budik = setTimeout(spust, ms);
    });
  }
  return async () => { konec = true; clearTimeout(budik); await bezi; };
}

// Jádro čte po částech jen do meze daného formuláře. Při překročení musí jít ještě vrátit 413.
function pozadavek(req: IncomingMessage) {
  const headers = new Headers();
  for (const k of ['origin', 'content-type', 'content-length', 'x-cas', 'x-nonce', 'x-podpis']) {
    const v = req.headers[k];
    if (v !== undefined) headers.set(k, String(v));
  }
  const method = req.method;
  const url = 'http://localhost' + req.url;
  if (method !== 'POST') return new Request(url, { method, headers });
  const proud = req.iterator({ destroyOnReturn: false });
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      const { done, value } = await proud.next();
      if (done) c.close();
      else c.enqueue(value);
    },
    async cancel() { await proud.return?.(); },
  });
  const init = { method, headers, body, duplex: 'half' };
  return new Request(url, init);
}

interface Volby { proxy?: string; limit?: number; lhuta?: number; over?: Overeni; kontrola?: (req: Request) => Promise<Response> }
const bezOvereni: Overeni = async () => ({ ok: false, duvod: 'bez-overeni' });

export function nastaveniHttp(site: Site, volby: Volby) {
  const { proxy, limit = site.limity?.ip ?? VYCHOZI_LIMITY.ip } = volby;
  if ((proxy && !ip(proxy)) || !Number.isSafeInteger(limit) || limit < 1) throw Error('nastaveni-http');
  return { proxy, limit };
}

export function server(site: Site, provoz: ReturnType<typeof provozDatabaze>, volby: Volby = {}) {
  const { proxy, limit } = nastaveniHttp(site, volby);
  const { lhuta = 30_000, over = bezOvereni } = volby;
  const pocty = new Map<string, number>();
  let minuta = 0;
  function povol(req: IncomingMessage) {
    const ted = Math.floor(Date.now() / 60_000);
    if (ted !== minuta) { minuta = ted; pocty.clear(); }
    const adresa = klicLimitu(ipNavstevnika(req.socket.remoteAddress ?? '', String(req.headers['x-forwarded-for'] ?? ''), proxy));
    const n = pocty.get(adresa) ?? 0;
    if (!adresa || n >= limit || (!n && pocty.size >= 10_000)) return false;
    pocty.set(adresa, n + 1);
    return true;
  }

  const prace = new Set<Promise<unknown>>();
  function waitUntil(p: Promise<unknown>) {
    prace.add(p);
    void p.catch(() => console.warn('chyba-pozadi')).finally(() => prace.delete(p));
  }

  async function vyrid(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    const chyba = (kod: number) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(kod, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chyba: kod }));
    };
    let nacteno = false;
    const konec = setTimeout(() => {
      chyba(nacteno ? 503 : 408);
      res.once('finish', () => req.destroy());
    }, lhuta);
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return chyba(400);
      if (req.method !== 'POST' && req.method !== 'OPTIONS' && req.method !== 'GET') return chyba(405);
      if (!(req.method === 'GET' && req.url === '/zdravi') && !povol(req)) {
        res.setHeader('Retry-After', '60');
        return chyba(429);
      }
      const v = volby.kontrola && req.method === 'GET' && req.url === '/kontrola/' + site.id
        ? await volby.kontrola(pozadavek(req)) : await prectiVstup(pozadavek(req), [site]);
      nacteno = true;
      if (res.writableEnded || res.destroyed) return;
      const r = v instanceof Response ? v : await provoz.prijmi(v, await pripravPodani(v, over, Date.now), { waitUntil });
      if (res.writableEnded || res.destroyed) return;
      r.headers.forEach((value, k) => res.setHeader(k, value));
      res.statusCode = r.status;
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch { chyba(503); }
    finally { clearTimeout(konec); }
  }

  const http = createServer({ headersTimeout: Math.min(lhuta, 10_000), requestTimeout: lhuta,
    connectionsCheckingInterval: 1000, maxHeaderSize: 16384 }, (req, res) => waitUntil(vyrid(req, res)));
  http.maxRequestsPerSocket = 1;
  http.maxConnections = 128;
  http.on('connection', socket => {
    const konec = setTimeout(() => socket.destroy(), lhuta + 1000);
    socket.once('close', () => clearTimeout(konec));
  });
  const zastav = casovac(() => provoz.cron('server'));
  let zavirani: Promise<void> | undefined;
  async function zavri() {
    const udrzba = zastav();
    await new Promise<void>(r => http.close(() => r()));
    while (prace.size) await Promise.allSettled([...prace]);
    await udrzba;
  }
  return { http, ukonci: () => zavirani ??= zavri() };
}
