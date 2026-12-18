import { nahled } from './nahled';
import type { Form, Site, Podani } from './typy';

const ADRESA = /^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;
export const platnyEmail = (s: string | undefined) => !!s && s.length <= 254 && ADRESA.test(s);

/** Otisk adresy do značky: samotná adresa se mezi technické záznamy neukládá. */
export async function otiskAdresy(adresa: string) {
  const b = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(adresa.trim().toLowerCase())));
  return [...b.slice(0, 8)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function pripravPotvrzeni(site: Site, form: Form, p: Podani) {
  const konf = site.potvrzeni;
  const text = konf?.formulare[p.formular];
  if (!konf || !text || p.stav !== 'overeno' || p.cesta === 'zaloha') return;
  const adresa = nahled(form, p.pole).email;
  if (platnyEmail(adresa)) return { adresa, text, kontakt: konf.kontakt };
}
