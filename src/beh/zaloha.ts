// Záloha do D1 při výpadku R2 a dokončení čekající pošty po obnově.
import { dopln, texty } from '../jadro/texty';
import { zpravaLimitu } from './odpoved';
import { prechod, type Env } from './env';
import type { Podani, Site } from '../jadro/typy';
import { den, nasledujici, predchozi } from '../jadro/cas';
import { nahled } from '../jadro/nahled';
import { limity } from '../jadro/limity';
import { emailTymu, posli, upozorni } from '../posta/cloudflare';
import { CEKA_MS, denPosty, prevezEmail, rezervujEmail, rozhodni, vypis, vysledekEmailu, type Pokus, type Posta } from '../uloziste/limity-r2';
import { odmitnutoMeta } from '../uloziste/metadata';
import { chybaUloziste } from '../uloziste/zaloha';

/** Záznam, jehož obnova selže tolikrát, se odloží stranou, aby neblokoval ostatní. */
export const MAX_POKUSU = 5;
/** Stav `ceka` starší než tohle cron dokončí (mladší může ještě zpracovávat původní požadavek). */
export { CEKA_MS };
const DAVKA = 10;
/** Každá obnova stojí kolem 10 operací R2; 20 za běh drží cron pod limitem dílčích požadavků Workeru. */
const MAX_ZA_BEH = 20;
const OBNOVA_MS = 15_000;
const DEN_MS = 86_400_000;

interface Radek { r: number; web: string; id: string; den: string; klic: string; telo: string; otisk: string; pokusy: number }

const vyprsi = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

/** Jedno upozornění denně bez R2 (značka v D1). */
export async function upozorniD1(env: Env, znacka: string, subject: string, text: string, now: number) {
  try {
    const r = await env.ZALOHA!.prepare('INSERT OR IGNORE INTO upozorneni (znacka, cas) VALUES (?, ?)').bind(znacka, new Date(now).toISOString()).run();
    if (r.meta.changes) await posli(env, env.MAIL_FROM, [env.ADMIN_TO], subject, text);
  } catch {
    console.warn('upozorneni-d1-selhalo');
  }
}

const KLIC = /^podani\/([a-z0-9-]{1,40})\/(\d{4}-\d{2}-\d{2})\/([0-9a-f-]{36})(-zaloha)?\.json$/;

export async function odesliPokus(env: Env, site: Site, p: Podani, pokus: Pokus, now: number) {
  let prilozeno = false;
  const ok = await emailTymu(env, site, site.forms[p.formular], p, 'bez-priloh', undefined, ma => { prilozeno = ma; });
  if (await vysledekEmailu(env.BUCKET, pokus, ok, prilozeno, now)) {
    const t = texty(site);
    await upozorni(env, site.from, `limity/${site.id}/${den(now)}/email-vzdano`, `${t.brana}: ${site.title} – ${t.odlozeno}`,
      dopln(t.odlozenoText, { web: site.title, pocet: 1 }));
  }
  return ok;
}

export async function dokoncitEmail(env: Env, sites: Site[], klic: string, now = Date.now()): Promise<'odeslano' | 'limit' | 'nic'> {
  const m = KLIC.exec(klic);
  const site = m ? sites.find((s) => s.id === m[1]) : undefined;
  if (!m || !site) return 'nic';
  const objekt = await env.BUCKET.get(klic);
  if (!objekt || objekt.customMetadata?.email !== 'ceka' || Number(objekt.customMetadata.emailDo) > now) return 'nic';
  const text = new TextDecoder().decode(await objekt.arrayBuffer());
  const zaznam = JSON.parse(text) as Podani;
  const form = Object.hasOwn(site.forms, zaznam.formular) ? site.forms[zaznam.formular] : undefined;
  if (!form || zaznam.id !== m[3]) return 'nic';
  const dokonci = (customMetadata: Record<string, string>) =>
    // Stejně jako v živém příjmu změníme i bajty JSON, aby starý ETag už neplatil.
    env.BUCKET.put(klic, text + '\n', { onlyIf: { etagMatches: objekt.etag }, customMetadata, httpMetadata: { contentType: 'application/json' } });
  if (objekt.customMetadata.otisk && !(await denPosty(env.BUCKET, site.id, m[2], objekt.customMetadata.otisk))) {
    await dokonci({ ...objekt.customMetadata, email: 'ne', bezUkolu: 'ano' });
    return 'nic';
  }
  const l = limity(site);
  const prefix = `limity/${site.id}/${m[2]}/`;
  // Rezervace z původního pokusu platí dál, nová se bere jen když žádná není. Kopie `-zaloha` (jiný obsah pod
  // stejným ID) si cizí rezervaci nepřivlastní, bere vždy vlastní.
  const druhy = objekt.customMetadata.druhyEmail === 'ano';
  const id = zaznam.id + (m[4] || (druhy ? '-prilohy' : ''));
  const rezervovano = await rezervujEmail(env.BUCKET, prefix, id, zaznam.stav, await vypis(env.BUCKET, `podani/${site.id}/${m[2]}/`), l);
  if (!rezervovano) {
    if (!await dokonci({ ...objekt.customMetadata, email: druhy ? 'ano' : 'limit' })) return 'nic';
    await upozorni(env, site.from, `limity/${site.id}/${m[2]}`, ...zpravaLimitu(site, m[2], 'obnova'));
    return 'limit';
  }
  const meta = { ...objekt.customMetadata, kvotaEmailu: 'rezervovano' };
  const pokus = await prevezEmail(env.BUCKET, { klic, etag: objekt.etag, telo: text, meta }, now);
  return pokus && await odesliPokus(env, site, zaznam, pokus, now) ? 'odeslano' : 'nic';
}

/** Obnoví jedno podání ze zálohy do R2. Podání ze zálohy je neověřené (náhradní cesta): e-mail jen v limitu neověřených, bez příloh. */
async function obnovJeden(env: Env, sites: Site[], z: Radek, now: number) {
  const site = sites.find((s) => s.id === z.web);
  if (!site) throw new Error('neznamy-web');
  const l = limity(site);
  const zaznam = JSON.parse(z.telo) as Podani;
  const form = Object.hasOwn(site.forms, zaznam.formular) ? site.forms[zaznam.formular] : undefined;
  if (!form) throw new Error('neznamy-formular');
  const podezrele = zaznam.stav === 'podezrele';
  let posta: Posta = 'ne';
  if (!podezrele) posta = rozhodni(await vypis(env.BUCKET, `podani/${site.id}/${z.den}/`), 'neovereno', await vypis(env.BUCKET, `limity/${site.id}/${z.den}/email/`), l);
  const n = nahled(form, zaznam.pole);
  const meta: Record<string, string> = {
    ...(prechod(env, site).dvojite || 'doD1' in zaznam ? { doD1: 'ano' } : {}),
    stav: zaznam.stav, email: posta === 'ano' ? 'ceka' : posta, turnstile: zaznam.turnstile.startsWith('overeno') ? 'overeno' : 'neovereno',
    formular: zaznam.formular, cas: zaznam.prijato_utc, otisk: z.otisk, jmeno: n.jmeno, odesilatel: n.email, zprava: n.zprava, prilohy: '0', cesta: 'zaloha',
    ...(zaznam.past === 'vyplnena' ? { past: 'vyplnena' } : {}),
  };
  const odmitnuto = !podezrele && zaznam.odmitnute?.length ? odmitnutoMeta(zaznam.odmitnute) : undefined;
  if (odmitnuto) meta.odmitnuto = odmitnuto;
  const zapis = (klic: string) => env.BUCKET.put(klic, z.telo, { onlyIf: { etagDoesNotMatch: '*' }, customMetadata: meta, httpMetadata: { contentType: 'application/json' } });
  // Přes půlnoc může v záloze skončit první pokus i opakování po ztracené odpovědi.
  const klice = [z.den, predchozi(z.den), nasledujici(z.den)].map((d) => z.klic.replace(`/${z.den}/`, `/${d}/`));
  for (const k of klice) {
    const stary = await env.BUCKET.head(k);
    if (stary?.customMetadata?.otisk === z.otisk) return dokoncitEmail(env, sites, k, now);
  }
  // Řádek z doby před 7. 12. 2026 (klíč v podezrele/): když stejné ID mezitím prošlo novou cestou do podani/,
  // zálohu jen uzavřeme, aby jedno podání nemělo dva záznamy. Otisky se liší (dřív příznak pasti), proto podle ID.
  if (podezrele) {
    for (const k of klice) {
      if (await env.BUCKET.head(k.replace(/^podezrele\//, 'podani/'))) return;
    }
  }
  let klic = z.klic;
  if (!(await zapis(klic))) {
    // Mezi kontrolou a zápisem mohlo stejné podání projít samo (živé opakování): pak jen dokončit, nic nezakládat.
    if ((await env.BUCKET.head(klic))?.customMetadata?.otisk === z.otisk) return dokoncitEmail(env, sites, klic, now);
    // Pod stejným ID je v R2 jiný obsah: uložit vedle jako `-zaloha`, nic nepřepsat.
    klic = klic.replace(/\.json$/, '-zaloha.json');
    if (!(await zapis(klic)) && (await env.BUCKET.head(klic))?.customMetadata?.otisk !== z.otisk) throw new Error('kolize-zalohy');
  }
  if (posta === 'limit')
    await upozorni(env, site.from, `limity/${site.id}/${z.den}`, ...zpravaLimitu(site, z.den, 'obnova'));
  await dokoncitEmail(env, sites, klic, now);
}

/** Cron každých 10 minut: obnova zálohy D1 do R2 kurzorem, dokončení starých `ceka`, úklid D1. */
export async function obnova(env: Env, sites: Site[], now: number) {
  try {
    // Zkušební zápis i čtení: při výpadku jen zápisů se záznamy nesmí odkládat stranou.
    await vyprsi(env.BUCKET.put('limity/_obnova', new Date(now).toISOString()), OBNOVA_MS);
    await vyprsi(env.BUCKET.list({ prefix: 'limity/', limit: 1, include: ['customMetadata'] }), OBNOVA_MS);
  } catch {
    console.warn('obnova: R2 nedostupné, čekám na další běh');
    return { obnoveno: 0, dokonceno: 0, r2: false };
  }
  let obnoveno = 0;
  let dokonceno = 0;
  const db = env.ZALOHA;
  // Výpadek D1 nesmí zastavit dokončení visících e-mailů v R2 níže.
  if (db) try {
    let zpracovano = 0;
    let chybVRade = 0;
    // Nejdřív podání, která při příjmu prošla Turnstile, potom ostatní: neověření roboti z fronty nesmí ověřeným
    // poptávkám vzít denní limit e-mailů neověřených (po obnově jsou všechna neověřená). Každý průchod má vlastní kurzor.
    davky: for (const podminka of ["kategorie = 'overeno'", "kategorie != 'overeno'"]) for (let kurzor = 0; ;) {
      const { results } = await db
        .prepare(`SELECT rowid AS r, web, id, den, klic, telo, otisk, pokusy FROM zaloha WHERE stav = 'ceka' AND ${podminka} AND rowid > ? ORDER BY rowid LIMIT ?`)
        .bind(kurzor, DAVKA)
        .all<Radek>();
      for (const z of results) {
        kurzor = z.r;
        zpracovano++;
        try {
          await vyprsi(obnovJeden(env, sites, z, now), OBNOVA_MS);
          await db.prepare("UPDATE zaloha SET stav = 'obnoveno', obnoveno = ?, chyba = NULL WHERE rowid = ?").bind(new Date(now).toISOString(), z.r).run();
          obnoveno++;
          chybVRade = 0;
        } catch (e) {
          const pokusy = z.pokusy + 1;
          const chyba = chybaUloziste(e);
          await db.prepare('UPDATE zaloha SET pokusy = ?, chyba = ?, stav = ? WHERE rowid = ?').bind(pokusy, chyba, pokusy >= MAX_POKUSU ? 'odlozeno' : 'ceka', z.r).run();
          console.warn('obnova-selhala', z.web, chyba);
          // Dvě chyby za sebou nejspíš znamenají výpadek, ne vadný záznam: další běh to zkusí znovu.
          if (++chybVRade >= 2) break davky;
        }
        if (zpracovano >= MAX_ZA_BEH) break davky;
      }
      if (results.length < DAVKA) break;
    }
    await db.prepare("DELETE FROM zaloha WHERE stav = 'obnoveno' AND obnoveno < ?").bind(new Date(now - 30 * DEN_MS).toISOString()).run();
    await db.prepare('DELETE FROM upozorneni WHERE cas < ?').bind(new Date(now - 90 * DEN_MS).toISOString()).run();
  } catch {
    console.warn('obnova: D1 nedostupná');
  }
  // E-maily, které zůstaly viset ve stavu `ceka` (dnes a dva dny zpět, aby je nezahodil ani delší výpadek).
  const dnes = den(now);
  for (const site of sites) {
    for (const d of [dnes, predchozi(dnes), predchozi(predchozi(dnes))]) {
      try {
        for (const o of await vypis(env.BUCKET, `podani/${site.id}/${d}/`)) {
          const cas = Date.parse(o.customMetadata?.cas || '');
          if (o.customMetadata?.email !== 'ceka' || !(now - cas > CEKA_MS)) continue;
          try {
            if ((await vyprsi(dokoncitEmail(env, sites, o.key, now), OBNOVA_MS)) !== 'nic') dokonceno++;
          } catch {
            console.warn('dokonceni-emailu-selhalo', site.id);
          }
        }
      } catch {
        console.warn('vypis-ceka-selhal', site.id);
      }
    }
  }
  return { obnoveno, dokonceno, r2: true };
}
