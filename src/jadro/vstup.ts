import { cs, texty, dopln } from './texty';
import { VYCHOZI_LIMITY } from './limity';
import type { Site } from './typy';
import { MAX_MB, MB, vstupSouboru, type Vstup } from './prilohy';

export const LIMIT_TELA = VYCHOZI_LIMITY.telo;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RIDICI = new RegExp('[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F-\\x9F' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(data === null ? null : JSON.stringify(data), {
    status,
    headers: { ...(data === null ? {} : { 'Content-Type': 'application/json; charset=utf-8' }), 'Cache-Control': 'no-store', ...headers },
  });

/** Tělo s tvrdým limitem bajtů, i bez Content-Length. Vrací null nad limitem. */
export async function precti(req: Request, limit = LIMIT_TELA): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(req.headers.get('Content-Length') || 0) > limit) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const casti: Uint8Array[] = [];
  let delka = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    delka += value.byteLength;
    if (delka > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    casti.push(value);
  }
  const out = new Uint8Array(delka);
  let i = 0;
  for (const c of casti) (out.set(c, i), (i += c.byteLength));
  return out;
}

/** Ořez, NFC, bez řídicích znaků. Víceřádkový je jen text. */
export const vycisti = (v: unknown, viceradek: boolean) => {
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
  const t = s.normalize('NFC').replace(/\r\n?/g, '\n').replace(RIDICI, '');
  return (viceradek ? t : t.replace(/[\n\t]+/g, ' ')).trim();
};

export const souhlasi = (v: string) => !!v && !/^(false|0|ne|no|off)$/i.test(v);

/** URL stránky může v parametrech, fragmentu i přihlašovacích údajích nést soukromá data. */
export function verejnaStranka(stranka: string, origin = '') {
  try {
    const url = new URL(stranka);
    if (url.protocol === 'https:') return (origin || url.origin) + url.pathname;
  } catch {}
  return origin ? origin + '/' : '';
}

/** Cesta, původ, meze těla a formulář. Chybný požadavek vyřídíme ještě před ověřením. */
export async function prectiVstup(req: Request, sites: Site[]) {
  const url = new URL(req.url);
  if (url.pathname === '/zdravi' && req.method === 'GET') return json(200, { ok: true });
  const m = /^\/s\/([a-z0-9-]{1,40})\/([a-z0-9-]{1,60})$/.exec(url.pathname);
  const site = m ? sites.find((s) => s.id === m[1]) : undefined;
  if (!m || !site) return json(404, { chyba: (sites.length === 1 ? texty(sites[0]) : cs).nenalezeno });
  const formular = m[2];
  const t = texty(site);
  const teloMax = site.limity?.telo ?? LIMIT_TELA;

  // CORS a původ: hlavička na všech odpovědích pro povolený původ
  const origin = req.headers.get('Origin') || '';
  let host = '';
  try {
    const o = new URL(origin);
    if (o.protocol === 'https:' && o.origin === origin && site.hosts.includes(o.hostname)) host = o.hostname;
  } catch {}
  const cors: Record<string, string> = host ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
  const form = Object.hasOwn(site.forms, formular) ? site.forms[formular] : undefined;
  if (!form || (req.method !== 'POST' && req.method !== 'OPTIONS')) return json(404, { chyba: t.nenalezeno }, cors);
  if (!host) return json(403, { chyba: t.puvod });
  if (req.method === 'OPTIONS')
    return json(204, null, { ...cors, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' });
  const odpoved = (status: number, data: unknown) => json(status, data, cors);

  // Velikost a typ: JSON, nebo multipart jen u formuláře s přílohami (JSON v části `data`)
  const typ = req.headers.get('Content-Type') || '';
  const multipart = /^multipart\/form-data\s*;/i.test(typ);
  if (!(multipart && form.files) && !/^application\/json\s*(;|$)/i.test(typ)) return odpoved(415, { chyba: t.typ });
  const maxMb = form.files ? Math.min(form.files.mb, MAX_MB) : 0;
  const limit = multipart ? maxMb * MB + teloMax * 2 : teloMax;
  const bytes = await precti(req, limit);
  if (!bytes) return odpoved(413, { chyba: multipart ? dopln(t.velikostPriloh, { mb: String(maxMb) }) : t.velikost, email: site.team });
  let telo: { id?: unknown; turnstile?: unknown; stranka?: unknown; pole?: unknown };
  const vstupSoubory: Vstup[] = [];
  try {
    let text: string;
    if (multipart) {
      const fd = await new Response(bytes, { headers: { 'Content-Type': typ } }).formData();
      const data = fd.get('data');
      if (typeof data !== 'string' || new TextEncoder().encode(data).byteLength > teloMax) throw Error();
      text = data;
      for (const [k, v] of fd) if (typeof v !== 'string') vstupSoubory.push(vstupSouboru(k, v));
    } else text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    telo = JSON.parse(text);
    if (!telo || typeof telo !== 'object' || Array.isArray(telo)) throw Error();
  } catch {
    return odpoved(400, { chyba: t.json });
  }
  const vstup = telo.pole && typeof telo.pole === 'object' && !Array.isArray(telo.pole) ? (telo.pole as Record<string, unknown>) : {};

  // Past je jen poznámka, vyplňuje ji i automatické doplňování prohlížeče.
  const past = vycisti(vstup.fg_hp, false) !== '';
  const pole: Record<string, string> = {};
  const chyby: string[] = [];
  for (const [k, f] of Object.entries(form.fields)) {
    const v = Object.hasOwn(vstup, k) ? vycisti(vstup[k], f.type === 'text') : '';
    if ((f.required && (f.type === 'consent' ? !souhlasi(v) : !v)) || v.length > f.max) chyby.push(k);
    else if (v) pole[k] = v;
  }
  if (chyby.length) return odpoved(422, { chyba: t.pole, pole: chyby });

  // ID podání od klienta
  const id = typeof telo.id === 'string' ? telo.id.toLowerCase() : '';
  if (!UUID.test(id)) return odpoved(400, { chyba: t.id });
  // Tabulka rozlišuje prostředí podle hostu uložené stránky.
  const stranka = verejnaStranka(vycisti(telo.stranka, false), origin).slice(0, 1024);
  return { site, form, formular, host, odpoved, id, pole, past, stranka, token: telo.turnstile, soubory: vstupSoubory };
}

export type PlatnyVstup = Exclude<Awaited<ReturnType<typeof prectiVstup>>, Response>;
