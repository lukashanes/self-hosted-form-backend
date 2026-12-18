// Kopie podání do Google Tabulky přes Apps Script web app (jen weby s volbou `tabulka` v registru).
// Jde až po uložení do R2 a mimo odpověď webu: selhání Googlu nemění odpověď ani e-mail týmu.
// Stav zápisu drží značka `limity/{web}/{den}/tabulka/{id}`; co se nepovedlo, dožene cron.
import { cs, dopln } from '../jadro/texty';
import type { Env } from './env';
import type { Podani, Site } from '../jadro/typy';
import { STROP_TABULKY } from '../jadro/limity';
import { den, predchozi } from '../jadro/cas';
import { verejnaStranka } from '../jadro/vstup';
import { denPosty, rezervujMisto, vypis } from '../uloziste/limity-r2';

export { STROP_TABULKY };
/** Podání, které skript tolikrát odmítne, se odloží stranou. Výpadek Googlu se do pokusů nepočítá. */
export const MAX_POKUSU_TABULKY = 5;
/** Cron sahá jen na podání a značky starší než tohle (mladší ještě může zpracovávat původní požadavek). */
export const TABULKA_CEKA_MS = 3 * 60_000;
const TABULKA_MS = 10_000;
const MAX_ZA_BEH = 10;
/** Apps Script přijme nejvýš 20 000 znaků těla; delší podání by odmítl, proto se zpráva případně zkrátí. */
const MAX_TELO = 19_000;

/** Jediný povolený cíl: nasazená web app Apps Scriptu. Cokoli jiného se neodešle. */
const ADRESA = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,200}\/exec$/;
const ID = /^[0-9a-f-]{36}$/;
const KLIC_PODANI = /^podani\/[a-z0-9-]{1,40}\/\d{4}-\d{2}-\d{2}\/([0-9a-f-]{36})\.json$/;
/** Chyby skriptu, které nejsou vinou podání, ale nastavení (klíč): do pokusů se nepočítají a běh končí. */
const CHYBY_NASTAVENI = ['podpis', 'chybi-klic'];

export type StavTabulky = 'ceka' | 'ano' | 'odlozeno' | 'strop';
type Vysledek = { stav: 'ano' } | { stav: 'vypadek' | 'odmitnuto'; chyba: string };

export const znacka = (web: string, d: string, id: string) => `limity/${web}/${d}/tabulka/${id}`;
const prefix = (web: string, d: string) => `limity/${web}/${d}/tabulka/`;

/** Adresa a klíč z proměnných `GS_{klic}_URL` a `GS_{klic}_HMAC`. Bez obojího (nebo s jinou adresou) je zápis vypnutý. */
export function nastaveni(env: Record<string, unknown>, site: Site): { url: string; hmac: string } | null {
  if (!site.tabulka) return null;
  const url = env[`GS_${site.tabulka.klic}_URL`];
  const hmac = env[`GS_${site.tabulka.klic}_HMAC`];
  if (typeof url !== 'string' || !ADRESA.test(url) || typeof hmac !== 'string' || hmac.length < 32) return null;
  return { url, hmac };
}

export async function podpis(data: string, klic: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(klic), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const b = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data)));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Produkce jen pro povolenou doménu webu mimo testovací adresy. */
const prostredi = (site: Site, stranka: string) => {
  try {
    const h = new URL(stranka).hostname;
    return site.hosts.includes(h) && !site.tabulka?.test?.includes(h) ? 'produkce' : 'dev';
  } catch {
    return 'dev';
  }
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Tělo požadavku: jen pole z registru, žádné interní údaje brány.
 * `cas` je čas odeslání do tabulky (skript podle něj odmítá staré požadavky), `prijato` čas, kdy podání přišlo
 * na bránu. Liší se u zápisů, které doháněl cron. Skript bez podpory `prijato` pole ignoruje a použije `cas`.
 */
export async function telo(site: Site, p: Podani, hmac: string, now: number) {
  const form = site.forms[p.formular];
  const pole = Object.fromEntries(Object.entries(p.pole).filter(([k]) => form && Object.hasOwn(form.fields, k)));
  const sestav = (x: Record<string, string>) =>
    JSON.stringify({
      cas: new Date(now).toISOString(), ...(ISO.test(p.prijato_utc) && Date.parse(p.prijato_utc) <= now ? { prijato: p.prijato_utc } : {}), web: site.id, formular: p.formular, potvrzenka: p.id.slice(0, 12), id: p.id,
      overeno: p.stav === 'overeno', prostredi: prostredi(site, p.stranka), stranka: verejnaStranka(p.stranka), pole: x,
    });
  const obalka = async (data: string) => JSON.stringify({ data, podpis: await podpis(data, hmac) });
  let out = await obalka(sestav(pole));
  // Dvojí kódování JSON umí dlouhou zprávu nafouknout: zkracujeme nejdelší pole, dokud se tělo nevejde.
  for (let i = 0; out.length > MAX_TELO && i < 8; i++) {
    const [k, v] = Object.entries(pole).sort((a, b) => b[1].length - a[1].length)[0] || [];
    if (!k || v.length < 200) break;
    pole[k] = v.slice(0, Math.floor(v.length / 2)) + ' … (zkráceno, celé znění je v e-mailu)';
    out = await obalka(sestav(pole));
  }
  return out;
}

export async function odesli(fetcher: typeof fetch, n: { url: string; hmac: string }, site: Site, p: Podani, now: number): Promise<Vysledek> {
  if (!ADRESA.test(n.url) || !ID.test(p.id)) return { stav: 'odmitnuto', chyba: 'neplatny-vstup' };
  try {
    const res = await fetcher(n.url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: await telo(site, p, n.hmac, now),
      redirect: 'follow', signal: AbortSignal.timeout(TABULKA_MS),
    });
    if (!res.ok) return { stav: 'vypadek', chyba: `http-${res.status}` };
    const o = (await res.json()) as { ok?: unknown; chyba?: unknown };
    if (o?.ok === true) return { stav: 'ano' };
    const chyba = typeof o?.chyba === 'string' && /^[a-z-]{1,30}$/.test(o.chyba) ? o.chyba : 'neznama';
    return { stav: CHYBY_NASTAVENI.includes(chyba) ? 'vypadek' : 'odmitnuto', chyba };
  } catch {
    return { stav: 'vypadek', chyba: 'nedostupny' };
  }
}

const meta = (stav: StavTabulky, pokusy: number, now: number, chyba = '') => ({
  customMetadata: { stav, pokusy: String(pokusy), cas: new Date(now).toISOString(), ...(chyba ? { chyba } : {}) },
});

/** Odešle jedno podání a zapíše výsledek do značky. Vrací true při výpadku (volající má přestat). */
async function zpracuj(env: Env, fetcher: typeof fetch, n: { url: string; hmac: string }, site: Site, p: Podani, d: string, pokusy: number, now: number) {
  const v = await odesli(fetcher, n, site, p, now);
  const klic = znacka(site.id, d, p.id);
  if (v.stav === 'ano') await env.BUCKET.put(klic, '', meta('ano', pokusy, now));
  else if (v.stav === 'vypadek') await env.BUCKET.put(klic, '', meta('ceka', pokusy, now, v.chyba));
  else await env.BUCKET.put(klic, '', meta(pokusy + 1 >= MAX_POKUSU_TABULKY ? 'odlozeno' : 'ceka', pokusy + 1, now, v.chyba));
  if (v.stav !== 'ano') console.warn('tabulka', site.id, v.stav, v.chyba);
  return v.stav;
}

const pocitane = (z: R2Object[]) => z.filter((o) => o.customMetadata?.stav !== 'strop').length;

/** Živý příjem i cron musejí před prvním pokusem získat místo i značku podání. */
async function zalozZnacku(env: Env, site: Site, d: string, id: string, pocet: number, now: number) {
  const web = site.id;
  const misto = await rezervujMisto(env.BUCKET, `limity/${web}/${d}/tabulka-mista/`, pocet, site.limity?.tabulka ?? STROP_TABULKY, id);
  const nova = await env.BUCKET.put(znacka(web, d, id), '', { onlyIf: { etagDoesNotMatch: '*' }, ...meta(misto ? 'ceka' : 'strop', 0, now) });
  return misto && !!nova;
}

/** Hned po přijetí podání (mimo odpověď webu). Značka založená podmíněným zápisem brání dvojímu odeslání. */
export async function zapisTabulky(env: Env, fetcher: typeof fetch, site: Site, p: Podani, d: string, now: number) {
  try {
    const n = nastaveni(env, site);
    if (!n || p.stav === 'podezrele') return;
    const klic = znacka(site.id, d, p.id);
    const znacky = await vypis(env.BUCKET, prefix(site.id, d));
    if (znacky.some((z) => z.key === klic) || !(await zalozZnacku(env, site, d, p.id, pocitane(znacky), now))) return;
    await zpracuj(env, fetcher, n, site, p, d, 0, now);
  } catch {
    console.warn('tabulka-selhala', site.id);
  }
}

/** Cron každých 10 minut: podání posledních tří dnů bez úspěšného zápisu (čekající, bez značky, po obnově ze zálohy). */
export async function dohnatTabulky(env: Env, sites: Site[], now: number, fetcher: typeof fetch = (i, init) => fetch(i, init)) {
  const out = { zapsano: 0, odmitnuto: 0, vypadek: false };
  let zpracovano = 0;
  const dnes = den(now);
  for (const site of sites) {
    const n = nastaveni(env, site);
    if (!n) continue;
    for (const d of [dnes, predchozi(dnes), predchozi(predchozi(dnes))]) {
      try {
        const znacky = await vypis(env.BUCKET, prefix(site.id, d));
        const podleId = new Map(znacky.map((o) => [o.key.slice(o.key.lastIndexOf('/') + 1), o.customMetadata || {}]));
        let pocet = pocitane(znacky);
        for (const o of await vypis(env.BUCKET, `podani/${site.id}/${d}/`)) {
          const id = KLIC_PODANI.exec(o.key)?.[1];
          const m = o.customMetadata || {};
          if (!id || m.kopie === 'd1' || m.bezUkolu || m.stav === 'podezrele' || !(now - Date.parse(m.cas || '') > TABULKA_CEKA_MS)) continue;
          const z = podleId.get(id);
          if (z && (z.stav !== 'ceka' || !(now - Date.parse(z.cas || '') > TABULKA_CEKA_MS))) continue;
          if (m.otisk && !await denPosty(env.BUCKET, site.id, d, m.otisk)) continue;
          if (!z) {
            if (!(await zalozZnacku(env, site, d, id, pocet, now))) continue;
            pocet++;
          }
          const objekt = await env.BUCKET.get(o.key);
          if (!objekt) continue;
          const p = JSON.parse(new TextDecoder().decode(await objekt.arrayBuffer())) as Podani;
          if (p.id !== id || p.web !== site.id || !Object.hasOwn(site.forms, p.formular)) continue;
          const stav = await zpracuj(env, fetcher, n, site, p, d, Number(z?.pokusy || 0), now);
          if (stav === 'vypadek') return { ...out, vypadek: true };
          if (stav === 'ano') out.zapsano++;
          else out.odmitnuto++;
          if (++zpracovano >= MAX_ZA_BEH) return out;
        }
      } catch {
        console.warn('tabulka-cron-selhal', site.id);
      }
    }
  }
  return out;
}

/** Počty pro ranní souhrn (jen výpisy s metadaty). `null` = web tabulku nemá nebo není nastavená. */
export async function stavTabulky(env: Env, site: Site, d: string, podani: R2Object[]) {
  if (!nastaveni(env, site)) return null;
  const znacky = await vypis(env.BUCKET, prefix(site.id, d));
  const pocet = (s: StavTabulky) => znacky.filter((o) => o.customMetadata?.stav === s).length;
  const maji = new Set(znacky.map((o) => o.key.slice(o.key.lastIndexOf('/') + 1)));
  const bez = podani.filter((o) => {
    const id = KLIC_PODANI.exec(o.key)?.[1];
    return id && o.customMetadata?.kopie !== 'd1' && !o.customMetadata?.bezUkolu && o.customMetadata?.stav !== 'podezrele' && !maji.has(id);
  }).length;
  return { zapsano: pocet('ano'), ceka: pocet('ceka') + bez, odlozeno: pocet('odlozeno'), strop: pocet('strop') };
}
export type PoctyTabulky = NonNullable<Awaited<ReturnType<typeof stavTabulky>>>;
export const textTabulky = (t: PoctyTabulky, vzor = cs.tabulka) => dopln(vzor, t);
