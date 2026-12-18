import type { Soubory, Objekt } from './rozhrani';
import { den, sLhutou } from '../jadro/cas';
import { kvotaZalohy, type Limity } from '../jadro/limity';
import { cisty } from '../jadro/prilohy';
import type { Site } from '../jadro/typy';
import { odmitnuteSoubory, odmitnutoMeta } from '../uloziste/metadata';
import { NedostupnaDatabaze, type Prijem, type Vysledek } from '../uloziste/rozhrani';
import { vypis } from '../uloziste/limity-r2';

const volne = { etagDoesNotMatch: '*' };
const prefix = (web: string) => 'nouzove/' + web + '/';
type Kopie = { podani: Prijem['podani']; otisk: string };
const MAX_POKUSU = 3;

// R2 nemá podmíněné delete. Během mazání nesmí stejný klíč získat nový obsah.
const zbytek = (o: Objekt) => o.size === 0 || !!o.customMetadata?.mazani;
const mazu = (o: Objekt, now: number) => Number(o.customMetadata?.mazani) > now;

export async function pocetKopii(bucket: Soubory, web: string, stav: 'ceka' | 'vadne') {
  let pocet = 0, cursor: string | undefined;
  do {
    const strana = await bucket.list({ prefix: prefix(web) + stav + '/', cursor, include: ['customMetadata'] });
    for (const o of strana.objects) if (stav === 'vadne' || !zbytek(o)) pocet++;
    cursor = strana.truncated ? strana.cursor : undefined;
  } while (cursor);
  return pocet;
}

async function odstran(bucket: Soubory, o: Objekt, now: number) {
  const zamek = await bucket.put(o.key, crypto.randomUUID(), {
    onlyIf: { etagMatches: o.etag }, customMetadata: { mazani: String(now + 180_000) },
  });
  if (!zamek) return;
  try {
    await bucket.delete(o.key);
  } catch {
    await bucket.put(o.key, '', { onlyIf: { etagMatches: zamek.etag } });
  }
}

async function uvolni(bucket: Soubory, misto: string, etag: string) {
  // Starý běh obnovy nesmí uvolnit místo obsazené někým dalším.
  await bucket.put(misto, '', { onlyIf: { etagMatches: etag } });
}

export async function nouzovaKopie(bucket: Soubory, v: Prijem, l: Limity, otisk: string, zapis = '', doR2 = false): Promise<Vysledek> {
  const { id, web, stav, prijato_utc } = v.podani;
  const klic = prefix(web) + 'ceka/' + id;
  const mista = prefix(web) + 'mista/' + den(Date.parse(prijato_utc)) + '/' + stav + '/';
  const odmitnute = v.soubory.filter(x => x.soubor.size || x.soubor.name)
    .map(x => ({ nazev: cisty(x.soubor.name) || 'soubor', duvod: 'uloziste' as const }));
  const podani = { ...v.podani, stav: 'neovereno' as const, cesta: 'zaloha' as const,
    ...(odmitnute.length ? { odmitnute } : {}) };
  delete podani.prilohy;
  const opakovani = (o: Objekt): Vysledek => o.customMetadata?.otisk === otisk
    ? { druh: 'duplicita', odmitnute: odmitnuteSoubory(o.customMetadata) } : { druh: 'kolize' };
  const stara = await bucket.head(klic);
  if (stara && !zbytek(stara)) return opakovani(stara);
  if (stara && mazu(stara, Date.parse(prijato_utc))) throw Error('probiha-mazani');
  const obsazeno = new Map((await vypis(bucket, mista)).map(o => [o.key, o]));
  const limit = kvotaZalohy(l, stav);
  for (let i = 0; i < limit; i++) {
    const misto = mista + i;
    const drive = obsazeno.get(misto);
    if (drive?.customMetadata?.id) continue;
    const rezervace = await bucket.put(misto, crypto.randomUUID(), {
      onlyIf: drive ? { etagMatches: drive.etag } : volne, customMetadata: { id },
    });
    if (!rezervace) continue;
    const meta = { otisk, misto, etag: rezervace.etag, zapis, doR2: doR2 ? 'ano' : '', odmitnuto: odmitnutoMeta(odmitnute) || '[]' };
    try {
      const nova = await bucket.put(klic, JSON.stringify({ podani, otisk }), {
        onlyIf: stara ? { etagMatches: stara.etag } : volne, customMetadata: meta,
      });
      if (nova) return { druh: 'nove', podani, ukoly: [], odmitnute: odmitnuteSoubory(meta) };
    } catch (e) {
      // Uložená kopie mohla jen ztratit odpověď. Její rezervaci musí uvolnit až obnova.
      const kopie = await bucket.head(klic);
      if (kopie?.customMetadata?.etag === rezervace.etag) return opakovani(kopie);
      await uvolni(bucket, misto, rezervace.etag);
      if (kopie && !zbytek(kopie)) return opakovani(kopie);
      throw e;
    }
    await uvolni(bucket, misto, rezervace.etag);
    break;
  }
  const soubezna = await bucket.head(klic);
  return soubezna && !zbytek(soubezna) ? opakovani(soubezna) : { druh: 'kvota' };
}

function precti(text: string, site: Site, id: string): Kopie | undefined {
  try {
    const { podani: p, otisk } = JSON.parse(text) as Kopie;
    if (!p || p.web !== site.id || p.id !== id || typeof p.formular !== 'string' || !Object.hasOwn(site.forms, p.formular) ||
      typeof otisk !== 'string' || !otisk || typeof p.prijato_utc !== 'string' || !Number.isFinite(Date.parse(p.prijato_utc)) ||
      typeof p.stranka !== 'string' || typeof p.turnstile !== 'string' || !p.pole || typeof p.pole !== 'object' ||
      Array.isArray(p.pole) || Object.values(p.pole).some(x => typeof x !== 'string') ||
      (p.odmitnute && (!Array.isArray(p.odmitnute) || p.odmitnute.some(x => typeof x.nazev !== 'string' || x.duvod !== 'uloziste')))) return;
    delete p.prilohy;
    return { podani: { ...p, stav: 'neovereno', cesta: 'zaloha' }, otisk };
  } catch {
    return;
  }
}

export async function obnovKopie(bucket: Soubory, site: Site, now: number, overZapis: () => Promise<void>,
  zapis: (v: Prijem, otisk: string, pokus?: string, doR2?: boolean) => Promise<Vysledek | undefined>) {
  const zaklad = prefix(site.id), ceka = zaklad + 'ceka/';
  // Další běh začne za dávkou, i když všech 20 klíčů zůstalo na místě.
  const kurzor = zaklad + 'kurzor';
  const startAfter = (await bucket.head(kurzor))?.customMetadata?.za || undefined;
  const davka: Objekt[] = [];
  let cursor: string | undefined;
  do {
    const strana = await bucket.list({ prefix: ceka, cursor, startAfter, limit: 20 - davka.length, include: ['customMetadata'] });
    davka.push(...strana.objects);
    cursor = strana.truncated ? strana.cursor : undefined;
  } while (cursor && davka.length < 20);
  if (cursor || startAfter) await bucket.put(kurzor, '', { customMetadata: { za: cursor ? davka[davka.length - 1].key : '' } });

  async function nacti(o: Objekt, verze: string) {
    const { key } = o;
    const chybaCteni = zaklad + 'cteni/' + verze;
    const odkaz = zaklad + 'vadne/' + verze + '-cteni';
    const chyba = await bucket.head(chybaCteni);
    let text: string;
    try {
      const objekt = await sLhutou(bucket.get(key));
      if (!objekt || objekt.etag !== o.etag) return;
      text = new TextDecoder().decode(await sLhutou(objekt.arrayBuffer()));
    } catch {
      // Bez bajtů lze odložit jen odkaz. Originál musí zůstat pro další pokus.
      await overZapis();
      const pokusy = Number(chyba?.customMetadata?.pokusy || 0) + 1;
      if (pokusy >= MAX_POKUSU) await bucket.put(odkaz, JSON.stringify({ klic: key }), { onlyIf: volne });
      else await bucket.put(chybaCteni, String(pokusy), {
        onlyIf: chyba ? { etagMatches: chyba.etag } : volne, customMetadata: { pokusy: String(pokusy) },
      });
      return;
    }
    if (chyba) await bucket.delete([odkaz, chybaCteni]);
    return text;
  }

  async function obnovJednu(o: Objekt) {
    if (mazu(o, now)) return;
    if (zbytek(o)) return odstran(bucket, o, now);
    const { key } = o;
    const id = key.slice(ceka.length), verze = id + '-' + o.etag;
    const text = await nacti(o, verze);
    if (text === undefined) return;
    const kopie = precti(text, site, id);
    let vadna = true;
    if (kopie && kopie.otisk === o.customMetadata?.otisk) {
      const { podani, otisk } = kopie;
      try {
        const vysledek = await zapis({ podani, otisk: async () => otisk, form: site.forms[podani.formular],
          soubory: [], ukoly: site.tabulka ? ['tym', 'tabulka'] : ['tym'] }, otisk, o.customMetadata.zapis, o.customMetadata.doR2 === 'ano');
        if (!vysledek || vysledek.druh === 'kvota') return;
        vadna = vysledek.druh === 'kolize';
      } catch {
        const pokusy = Number(o.customMetadata.pokusy || 0) + 1;
        if (pokusy < MAX_POKUSU) {
          await overZapis();
          // Změna bajtů mění i ETag, souběžná obnova nezapočte stejnou chybu dvakrát.
          await bucket.put(key, text + '\n', {
            onlyIf: { etagMatches: o.etag }, customMetadata: { ...o.customMetadata, pokusy: String(pokusy) },
          });
          return;
        }
      }
    }
    if (vadna) {
      await overZapis();
      await bucket.put(zaklad + 'vadne/' + verze, text, { onlyIf: volne });
    }
    const { misto, etag } = o.customMetadata || {};
    if (misto?.startsWith(zaklad + 'mista/') && etag) await uvolni(bucket, misto, etag);
    await odstran(bucket, o, now);
  }
  for (const o of davka) {
    try {
      await obnovJednu(o);
    } catch (e) {
      if (e instanceof NedostupnaDatabaze) throw e;
      console.warn('obnova-kopie-selhala', site.id);
    }
  }
}
