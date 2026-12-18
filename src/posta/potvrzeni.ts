import { dopln, texty } from '../jadro/texty';
// Potvrzení návštěvníkovi po odeslání formuláře (jen weby s volbou `potvrzeni` v registru).
// Jde jen po podání ověřeném Turnstile, nejvýš jednou na podání, s denním limitem na web i na adresu:
// brána nesmí jít použít k rozesílání pošty na cizí adresy. Selhání nemění odpověď webu ani e-mail týmu.
import type { Form, Site, Podani } from '../jadro/typy';
import type { Provoz } from '../beh/env';
import { otiskAdresy, pripravPotvrzeni } from '../jadro/potvrzeni';
import { limity, LIMIT_POTVRZENI, LIMIT_POTVRZENI_ADRESA } from '../jadro/limity';
import { rezervujMisto, vypis } from '../uloziste/limity-r2';
import { posli, sJmenem, upozorni } from './cloudflare';
import { obsahPotvrzeni } from './sablona';

export { LIMIT_POTVRZENI, LIMIT_POTVRZENI_ADRESA, otiskAdresy, pripravPotvrzeni };

export const znackaPotvrzeni = (web: string, d: string, id: string) => `limity/${web}/${d}/potvrzeni/${id}`;
const prefix = (web: string, d: string) => `limity/${web}/${d}/potvrzeni/`;

export function posliPotvrzeni(env: Provoz, site: Site, p: Podani, { adresa, text, kontakt }: NonNullable<ReturnType<typeof pripravPotvrzeni>>) {
  return posli(env, sJmenem(site.from, site.title), [adresa], text.predmet, obsahPotvrzeni({ site, p, text, kontakt }), sJmenem(kontakt.email, site.title));
}

export async function potvrzeniNavstevnikovi(env: Provoz, site: Site, form: Form, p: Podani, d: string, signal?: AbortSignal) {
  try {
    const potvrzeni = pripravPotvrzeni(site, form, p);
    if (!potvrzeni) return false;
    const l = limity(site);
    const znacky = await vypis(env.BUCKET, prefix(site.id, d));
    const klic = znackaPotvrzeni(site.id, d, p.id);
    const drive = znacky.find(z => z.key === klic);
    if (drive?.customMetadata?.stav === 'ano') return true;
    // Jen fronta smí opakovat neúspěšný pokus nebo převzít opuštěnou značku.
    if (drive && (!signal || Number(drive.customMetadata?.do) > Date.now())) return false;
    const o = await otiskAdresy(potvrzeni.adresa);
    const mista = `limity/${site.id}/${d}/potvrzeni-mista/`;
    const pocet = znacky.filter((z) => z.customMetadata?.adresa === o).length;
    if (!drive && znacky.length < l.potvrzeni && !(await rezervujMisto(env.BUCKET, mista + o + '/', pocet, l.naAdresu, p.id))) return false;
    if (!drive && !(await rezervujMisto(env.BUCKET, mista + 'web/', znacky.length, l.potvrzeni, p.id))) {
      await upozorni(env, site.from, `limity/${site.id}/${d}/potvrzeni-limit`, ...zpravaPotvrzeni(site, d));
      return false;
    }
    const meta = (stav: string) => ({ customMetadata: { adresa: o, stav, formular: p.formular } });
    const onlyIf = drive ? { etagMatches: drive.etag } : { etagDoesNotMatch: '*' };
    const pokus = await env.BUCKET.put(klic, crypto.randomUUID(), {
      onlyIf, customMetadata: { ...meta('ceka').customMetadata, do: String(Date.now() + 180_000) },
    });
    if (!pokus) return false;
    const ok = !signal?.aborted && await posliPotvrzeni(env, site, p, potvrzeni);
    await env.BUCKET.put(klic, '', { onlyIf: { etagMatches: pokus.etag }, ...meta(ok ? 'ano' : 'selhalo') });
    return ok;
  } catch {
    console.warn('potvrzeni-selhalo', site.id);
    return false;
  }
}

export function zpravaPotvrzeni(site: Site, d: string): [string, string] {
  const t = texty(site);
  const hodnoty = { web: site.title, den: d, pocet: limity(site).potvrzeni };
  return [dopln(t.potvrzeniPredmet, hodnoty), dopln(t.potvrzeniText, hodnoty)];
}
