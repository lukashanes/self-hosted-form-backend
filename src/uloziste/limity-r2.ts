import type { Soubory, Objekt } from '../soubory/rozhrani';
// Výpisy a denní rezervace ve starém úložišti.
import { predchozi, nasledujici, sLhutou } from '../jadro/cas';
import { LIMIT_EMAILU, LIMIT_NEOVERENYCH, VYCHOZI_LIMITY } from '../jadro/limity';
import type { Stav } from '../jadro/typy';

export type Posta = 'ano' | 'limit' | 'ne';
export { LIMIT_EMAILU, LIMIT_NEOVERENYCH };

/** Výpis prefixu s metadaty, se stránkováním přes cursor. Nečte jednotlivé soubory. */
export function vypis(bucket: R2Bucket, prefix: string): Promise<R2Object[]>;
export function vypis(bucket: Soubory, prefix: string): Promise<Objekt[]>;
export async function vypis(bucket: Soubory, prefix: string): Promise<Objekt[]> {
  const out: Objekt[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000, include: ['customMetadata'] });
    out.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

/** Výpis započte i staré záznamy bez rezervace. O stejném volném místě rozhodne až podmíněný zápis. */
export async function rezervujMisto(bucket: Soubory, prefix: string, obsazeno: number, limit: number, id: string) {
  for (let i = obsazeno + 1; i <= limit; i++) {
    const klic = prefix + i;
    if (await bucket.put(klic, '', { onlyIf: { etagDoesNotMatch: '*' }, customMetadata: { id } })) return true;
    // Stejné ID dokončí stejnou rezervaci. Samotné podání i jeho značky se dál zakládají podmíněně.
    if ((await bucket.head(klic))?.customMetadata?.id === id) return true;
  }
  return false;
}

/** Dva souběžné zápisy přes půlnoc mají různé klíče podání. Poštu smí dokončit jen jeden den.
 * Otisk zahrnuje i ID. V rámci vítězného dne dál rozhoduje ETag podání (včetně opakování a povýšení). */
export async function denPosty(bucket: Soubory, web: string, d: string, otisk: string, strana: 'r2' | 'd1' = 'r2') {
  const klic = `limity/${web}/email/${otisk}`;
  const zapis = (onlyIf: R2Conditional) => bucket.put(klic, d, { onlyIf, customMetadata: { den: d, strana } });
  if (await zapis({ etagDoesNotMatch: '*' })) return true;
  const stary = await bucket.head(klic);
  const puvodni = stary?.customMetadata?.den;
  if (!puvodni) throw Error('chybi-den-posty');
  if (puvodni === d || strana === 'd1' || stary?.customMetadata?.strana === 'd1')
    return (stary?.customMetadata?.strana ?? 'r2') === strana;
  if (puvodni === predchozi(d) || puvodni === nasledujici(d)) return false;
  // Starší značku mimo dvoudenní okno lze nahradit.
  if (stary && await zapis({ etagMatches: stary.etag })) return true;
  const nyni = (await bucket.head(klic))?.customMetadata;
  return nyni?.den === d && nyni.strana !== 'd1';
}

const legacyPocetEmailu = (dnes: Objekt[]) =>
  dnes.filter((o) => o.customMetadata?.email === 'ano' && o.customMetadata?.kvotaEmailu !== 'rezervovano');

/** Rozhodnutí o e-mailu započítává i podmíněné sloty, které ještě nejsou v metadatech podání. */
export function rozhodni(dnes: R2Object[], stav: Stav, rezervace: R2Object[] = [], l = VYCHOZI_LIMITY): Posta {
  if (stav === 'podezrele') return 'ne';
  const legacy = legacyPocetEmailu(dnes);
  const celkem = legacy.length + rezervace.filter((o) => o.customMetadata?.typ === 'celkem').length;
  const neoverene =
    legacy.filter((o) => o.customMetadata?.stav === 'neovereno' || o.customMetadata?.predchoziNeoverenyEmail === 'ano').length +
    rezervace.filter((o) => o.customMetadata?.typ === 'neovereno').length;
  if (celkem >= l.emaily) return 'limit';
  if (stav === 'neovereno' && neoverene >= l.neoverene) return 'limit';
  return 'ano';
}

/** Rezervuje e-mailový pokus podmíněným zápisem do jednoho z denních slotů v R2.
 * `false` = limit je plný. Technická chyba R2 se vyhodí, aby se nezaměnila s limitem: záznam zůstane `ceka`
 * a e-mail dokončí opakování nebo cron. */
export async function rezervujEmail(bucket: Soubory, prefix: string, id: string, stav: Stav, dnes: Objekt[], l = VYCHOZI_LIMITY): Promise<boolean> {
  {
    const legacy = legacyPocetEmailu(dnes);
    const celkemMax = l.emaily - legacy.length;
    const rezervacePrefix = `${prefix}email/`;
    const rezervace = await vypis(bucket, rezervacePrefix);
    const vlastni = (o: Objekt, typ: string) => o.customMetadata?.typ === typ && o.customMetadata.id === id;
    if (rezervace.some(o => vlastni(o, 'celkem'))) return true;

    const rezervujSlot = async (typ: 'celkem' | 'neovereno', maximum: number) => {
      const obsazene = new Set(rezervace.filter((o) => o.customMetadata?.typ === typ).map((o) => o.key));
      for (let i = 1; i <= maximum; i++) {
        const klic = `${rezervacePrefix}${typ}/${String(i).padStart(3, '0')}`;
        if (obsazene.has(klic)) continue;
        const ulozeny = await bucket.put(klic, id, {
          onlyIf: { etagDoesNotMatch: '*' },
          customMetadata: { typ, id, stav },
        });
        if (ulozeny || (await bucket.head(klic))?.customMetadata?.id === id) return true;
      }
      return false;
    };

    if (stav === 'neovereno' && !rezervace.some(o => vlastni(o, 'neovereno'))) {
      const legacyNeoverene = legacy.filter(
        (o) => o.customMetadata?.stav === 'neovereno' || o.customMetadata?.predchoziNeoverenyEmail === 'ano',
      ).length;
      const neovereneMax = l.neoverene - legacyNeoverene;
      const pocetNeoverenych = rezervace.filter((o) => o.customMetadata?.typ === 'neovereno').length;
      if (pocetNeoverenych >= neovereneMax || !(await rezervujSlot('neovereno', neovereneMax))) return false;
    }
    return rezervujSlot('celkem', celkemMax);
  }
}

export const CEKA_MS = 3 * 60_000;
// Trvale odmítaný e-mail se nesmí zkoušet bez konce. Cron běží po 10 minutách a hlídá tři dny.
const PRODLEVY_MIN = [9, 19, 39, 79, 179, 359, 719, 1439];
export type Pokus = { klic: string; etag: string; telo: string; meta: Record<string, string> };

// I při ETagu z těla musí každé převzetí zneplatnit dřívější zápis. LF nemění hodnotu JSON.
function zapis(bucket: R2Bucket, p: Pokus, customMetadata: Record<string, string>) {
  return sLhutou(bucket.put(p.klic, p.telo + '\n', {
    onlyIf: { etagMatches: p.etag }, customMetadata, httpMetadata: { contentType: 'application/json' },
  }));
}

async function nactiPokus(bucket: R2Bucket, klic: string, token: string): Promise<Pokus | undefined> {
  const o = await sLhutou(bucket.get(klic));
  if (!o || o.customMetadata?.pokusEmailu !== token) return;
  return { klic, etag: o.etag, telo: new TextDecoder().decode(await o.arrayBuffer()), meta: o.customMetadata };
}

export async function prevezEmail(bucket: R2Bucket, p: Pokus, now: number): Promise<Pokus | undefined> {
  if (Number(p.meta.emailDo) > now) return;
  const meta = { ...p.meta, email: 'ceka', emailDo: String(now + CEKA_MS), pokusEmailu: crypto.randomUUID() };
  try {
    const r = await zapis(bucket, p, meta);
    if (r) return { ...p, telo: p.telo + '\n', etag: r.etag, meta };
  } catch (e) {
    const ulozeny = await nactiPokus(bucket, p.klic, meta.pokusEmailu);
    if (!ulozeny) throw e;
    return ulozeny;
  }
}

/** Vrací true, když se e-mail po posledním neúspěchu vzdává. */
export async function vysledekEmailu(bucket: R2Bucket, p: Pokus, ok: boolean, prilozeno: boolean, now: number) {
  const neovereny = p.meta.stav === 'neovereno';
  // Po ztrátě odpovědi opakujeme jen zápis výsledku. Povýšení mohlo mezitím změnit tělo.
  for (let i = 0; i < 3; i++) {
    const { emailDo, pokusEmailu, neuspechy = '0', ...meta } = p.meta;
    const prodleva = PRODLEVY_MIN[Number(neuspechy)];
    if (!ok) {
      if (prodleva) Object.assign(meta, { neuspechy: String(Number(neuspechy) + 1), emailDo: String(now + prodleva * 60_000) });
      else meta.email = 'ne';
    } else {
      meta.email = 'ano';
      meta.prilozeno = prilozeno ? 'ano' : 'ne';
      // Teprve po úspěchu prvního pokusu potřebují nově ověřené přílohy druhou rezervaci.
      if (neovereny && meta.stav === 'overeno' && Number(meta.prilohy) > 0) {
        meta.email = 'ceka';
        meta.druhyEmail = 'ano';
      }
    }
    try {
      if (await zapis(bucket, p, meta)) return !ok && !prodleva;
      const zmena = await nactiPokus(bucket, p.klic, pokusEmailu);
      if (!zmena) return false;
      p = zmena;
    } catch {
      // I po ztracené odpovědi je podmínka se stejným ETagem bezpečná.
    }
  }
  throw Error('vysledek-emailu');
}
