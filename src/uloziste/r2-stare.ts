// Přechodné úložiště. Jen chyba před nalezením nebo zápisem záznamu dovolí zálohu do D1.
import { den, predchozi } from '../jadro/cas';
import { KVOTA, VYCHOZI_LIMITY, type Limity } from '../jadro/limity';
import { nahled } from '../jadro/nahled';
import { cisty, vyber, type Odmitnuty } from '../jadro/prilohy';
import type { Podani } from '../jadro/typy';
import { ulozPrilohy } from '../soubory/r2';
import { denPosty, prevezEmail, rezervujEmail, rezervujMisto, rozhodni, vypis, type Pokus } from './limity-r2';
import { odmitnuteSoubory, odmitnuteZR2, odmitnutoMeta } from './metadata';
import type { Prijem, Uloziste, Vysledek } from './rozhrani';
import { legacyShoda } from './starsi';
import { chybaUloziste, ulozZalohu } from './zaloha';

export { KVOTA };
const ZAPIS_MS = 5000;
const vyprsi = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

// Pokyny pro dnešní Worker, mimo společné rozhraní databází.
export type VysledekR2 = Vysledek & {
  dokoncitEmail?: string;
  pokus?: Pokus;
  upozorneni?: 'kvota' | 'limit' | 'zaloha';
};

export function r2Stare(bucket: R2Bucket, zaloha?: D1Database, kopirovat = false, l = VYCHOZI_LIMITY) {
  return {
    prijmi: (vstup: Prijem) => prijmi(bucket, zaloha, vstup, kopirovat, l),
  } satisfies Uloziste;
}

async function prijmi(bucket: R2Bucket, zaloha: D1Database | undefined, vstup: Prijem, kopirovat: boolean, l: Limity): Promise<VysledekR2> {
  const { podani, form, soubory, ukoly } = vstup;
  const { id, web, stav, pole, past } = podani;
  const now = Date.parse(podani.prijato_utc);
  const dnes = den(now);
  const klic = `podani/${web}/${dnes}/${id}.json`;

  async function duplicita(ulozeny: R2Object, klic: string, otisk?: string): Promise<VysledekR2> {
    const meta = ulozeny.customMetadata;
    if (meta?.otisk) {
      if (meta.otisk !== (otisk ?? await vstup.otisk())) return { druh: 'kolize' };
      return { druh: 'duplicita', odmitnute: await odmitnuteZR2(bucket, ulozeny), dokoncitEmail: meta.email === 'ceka' ? klic : undefined };
    }
    if (!(await legacyShoda(bucket, klic, vstup))) return { druh: 'kolize' };
    return { druh: 'duplicita', odmitnute: odmitnuteSoubory(meta) };
  }

  let vR2 = false;
  try {
    // Hledáme také včera a mezi staršími podezřelými podáními.
    const kandidati = [dnes, predchozi(dnes)].flatMap((dd) => ['podani', 'podezrele'].map((p) => `${p}/${web}/${dd}/${id}.json`));
    const drivejsiNalezy = await vyprsi(Promise.all(kandidati.map((k) => bucket.head(k))), ZAPIS_MS);
    const drivejsi = drivejsiNalezy.find(Boolean);
    if (drivejsi) {
      vR2 = true;
      return await duplicita(drivejsi, kandidati[drivejsiNalezy.indexOf(drivejsi)]);
    }

    // Rezervace příjmu sdílejí výpis s rezervacemi pošty, do počtu e-mailů se nepočítají.
    const dnesni = await vyprsi(vypis(bucket, `podani/${web}/${dnes}/`), ZAPIS_MS);
    const rezervace = `limity/${web}/${dnes}/email/`;
    if (stav !== 'overeno' && !(await vyprsi(rezervujMisto(bucket, rezervace + 'prijem/', dnesni.length, l.podani, id), ZAPIS_MS))) {
      return { druh: 'kvota', upozorneni: 'kvota' };
    }
    const emaily = await vyprsi(vypis(bucket, rezervace), ZAPIS_MS);
    let posta = ukoly.includes('tym') ? rozhodni(dnesni, stav, emaily, l) : 'ne';
    const sPrilohami = dnesni.filter((o) => o.customMetadata?.stav !== 'overeno' && Number(o.customMetadata?.prilohy || 0) > 0).length;
    let vybrane = await vyber(form, soubory, stav, sPrilohami, l.prilohy);
    if (stav === 'neovereno' && vybrane.prijate.length &&
        !await vyprsi(rezervujMisto(bucket, rezervace + 'prilohy/', sPrilohami, l.prilohy, id), ZAPIS_MS))
      vybrane = await vyber(form, soubory, stav, l.prilohy, l.prilohy);
    const { prijate, odmitnute } = vybrane;
    const otisk = await vstup.otisk();
    const zaznam = await ulozPrilohy(bucket, podani, dnes, prijate, odmitnute);
    const pocetPriloh = zaznam.prilohy?.length || 0;
    const odmitnutePodani = zaznam.odmitnute;
    const n = nahled(form, pole);
    const meta: Record<string, string> = {
      ...(kopirovat ? { doD1: 'ano' } : {}), stav, email: posta === 'ano' ? 'ceka' : posta, turnstile: stav, formular: zaznam.formular, cas: zaznam.prijato_utc, otisk,
      jmeno: n.jmeno, odesilatel: n.email, zprava: n.zprava, prilohy: String(pocetPriloh), ...(past ? { past: 'vyplnena' } : {}),
    };
    const odmitnutoM = odmitnutePodani?.length ? odmitnutoMeta(odmitnutePodani) : undefined;
    if (odmitnutoM) meta.odmitnuto = odmitnutoM;
    const zapis = (onlyIf: R2Conditional, metadata: Record<string, string> = meta) =>
      vyprsi(
        // Při dokončení musí změnit ETag i úložiště, které ho počítá jen z těla. LF nemění hodnotu JSON.
        bucket.put(klic, JSON.stringify(zaznam) + (metadata.email === 'ceka' ? '' : '\n'), {
          onlyIf, customMetadata: metadata, httpMetadata: { contentType: 'application/json' },
        }),
        ZAPIS_MS,
      );
    let ulozenyZaznam = await zapis({ etagDoesNotMatch: '*' });
    vR2 = true;
    const druh = ulozenyZaznam ? 'nove' : 'povyseno';
    let emailUzOdesel = false;
    let pokus: Pokus | undefined;
    let starsiEmailBezRezervace = false;
    if (!ulozenyZaznam) {
      const puvodni = await bucket.head(klic);
      if (!puvodni) throw new Error('chybi-zaznam-po-podminenem-zapisu');
      const stara = puvodni.customMetadata;
      // Povýšit lze jen stejné neověřené podání, které mezitím vyhrálo souběžný zápis.
      if (stara?.kopie === 'd1' || stav !== 'overeno' || stara?.stav !== 'neovereno' || stara.otisk !== otisk)
        return await duplicita(puvodni, klic, otisk);

      emailUzOdesel = stara.email === 'ano';
      starsiEmailBezRezervace = emailUzOdesel && stara.kvotaEmailu !== 'rezervovano';
      // Druhý e-mail jen s přílohami, které v prvním chyběly.
      const bezDruhehoEmailu = emailUzOdesel && !pocetPriloh;
      if (stara.email === 'ceka' && stara.pokusEmailu) {
        Object.assign(meta, { email: 'ceka', pokusEmailu: stara.pokusEmailu, emailDo: stara.emailDo });
        posta = 'ne';
      }
      if (bezDruhehoEmailu) posta = 'ne';
      if (emailUzOdesel) {
        meta.prilozeno = 'ne';
        if (posta !== 'ano') meta.email = 'ano';
      }
      if (pocetPriloh && emailUzOdesel) meta.druhyEmail = 'ano';
      if (stara.kvotaEmailu === 'rezervovano' || (bezDruhehoEmailu && stara.kvotaEmailu))
        meta.kvotaEmailu = stara.kvotaEmailu;
      if (starsiEmailBezRezervace || (bezDruhehoEmailu && stara.predchoziNeoverenyEmail === 'ano'))
        meta.predchoziNeoverenyEmail = 'ano';

      ulozenyZaznam = await zapis({ etagMatches: puvodni.etag }, meta);
      if (!ulozenyZaznam) {
        const nyni = await bucket.head(klic);
        if (!nyni) throw new Error('chybi-zaznam-po-podminenem-zapisu');
        return await duplicita(nyni, klic, otisk);
      }
    }

    if ((posta === 'ano' || ukoly.includes('potvrzeni') || ukoly.includes('tabulka')) && !(await vyprsi(denPosty(bucket, web, dnes, otisk), ZAPIS_MS))) {
      await zapis({ etagMatches: ulozenyZaznam.etag }, { ...meta, email: 'ne', bezUkolu: 'ano' });
      return { druh, podani: zaznam, ukoly: [], odmitnute: odmitnutePodani ?? [] };
    }
    if (posta === 'ano') {
      const rezervovano = await rezervujEmail(bucket, `limity/${web}/${dnes}/`, meta.druhyEmail ? id + '-prilohy' : id, stav, dnesni, l);
      posta = rezervovano ? 'ano' : 'limit';
      // Původní e-mail se do limitu počítá dál i po povýšení.
      const metaFinalni: Record<string, string> = {
        ...meta, email: rezervovano ? 'ceka' : emailUzOdesel ? 'ano' : 'limit',
        ...(rezervovano && !starsiEmailBezRezervace ? { kvotaEmailu: 'rezervovano' } : {}),
      };
      if (rezervovano) pokus = await prevezEmail(bucket, {
        klic, etag: ulozenyZaznam.etag, telo: JSON.stringify(zaznam), meta: metaFinalni,
      }, now);
      const aktualizovany = rezervovano ? pokus : await zapis({ etagMatches: ulozenyZaznam.etag }, metaFinalni);
      if (!aktualizovany) {
        // Záznam mezitím převzal souběžný pokus (povýšení nebo dokončení e-mailu): podání je přijaté a e-mail
        // pošle ten, kdo zápis vyhrál (případně cron u `ceka`). Druhý e-mail odsud neposíláme.
        const nyni = await bucket.head(klic);
        if (nyni?.customMetadata?.otisk === otisk) return { druh: 'duplicita', odmitnute: await odmitnuteZR2(bucket, nyni) };
        throw new Error('e-mailova-rezervace-nepotvrzena-v-metadatech');
      }
    }

    return {
      druh, podani: zaznam, odmitnute: odmitnutePodani ?? [], pokus,
      ukoly: ukoly.filter((u) => u !== 'tym' || posta === 'ano'),
      upozorneni: posta === 'limit' ? 'limit' : undefined,
    };
  } catch (e) {
    console.error('zapis-selhal', web, chybaUloziste(e));
    if (vR2 || !zaloha) throw e;
    try {
      return await zalohuj(zaloha, vstup, dnes, klic, now, kopirovat, l);
    } catch (z) {
      console.error('zaloha-selhala', web, chybaUloziste(z));
      throw z;
    }
  }
}

/** Záloha obsahuje jen text. Poštu zajistí až obnova. */
async function zalohuj(db: D1Database, vstup: Prijem, dnes: string, klic: string, now: number, kopirovat: boolean, l: Limity): Promise<VysledekR2> {
  const { past, ...zaklad } = vstup.podani;
  const { web, id, stav } = zaklad;
  const soubory = vstup.soubory.filter((v) => v.soubor.size > 0 || v.soubor.name);
  const odmitnute: Odmitnuty[] = soubory.map((v) => ({ nazev: cisty(v.soubor.name) || 'soubor', duvod: 'uloziste' }));
  const zaznam: Podani = { ...zaklad, stav: 'neovereno', ...(odmitnute.length ? { odmitnute } : {}), cesta: 'zaloha', ...(past ? { past } : {}) };
  const vysledek = await ulozZalohu(db, l, { web, id, den: dnes, klic, kategorie: stav,
    zaznam: { ...zaznam, ...(kopirovat ? { doD1: true } : {}) }, otisk: await vstup.otisk(), now });
  if (vysledek === 'kolize' || vysledek === 'kvota') return { druh: vysledek };
  console.warn('zaloha-d1', web, vysledek);
  if (vysledek === 'duplicita') return { druh: 'duplicita', odmitnute, upozorneni: 'zaloha' };
  return { druh: 'nove', podani: zaznam, ukoly: [], odmitnute, upozorneni: 'zaloha' };
}
