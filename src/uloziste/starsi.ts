import { TYPY, nazev, signatura, type PrilohaZaznam } from '../jadro/prilohy';
import type { Podani } from '../jadro/typy';
import type { Prijem } from './rozhrani';

/** Staré objekty bez otisku vyžadují shodu textu i všech uložených bajtů příloh. */
export async function legacyShoda(bucket: R2Bucket, klic: string, vstup: Prijem) {
  const { podani: { id, web, formular, pole }, form, soubory: vstupSoubory } = vstup;
  const stejnaPole = (ulozena: unknown) => {
    if (!ulozena || typeof ulozena !== 'object' || Array.isArray(ulozena)) return false;
    const a = ulozena as Record<string, unknown>;
    const klice = [...new Set([...Object.keys(a), ...Object.keys(pole)])].sort();
    return klice.every((k) => a[k] === pole[k]);
  };
  const ulozeny = await bucket.get(klic);
  if (!ulozeny) return false;
  let starsi: Partial<Podani>;
  try {
    starsi = JSON.parse(new TextDecoder().decode(await ulozeny.arrayBuffer())) as Partial<Podani>;
  } catch {
    return false;
  }
  if (
    starsi.id !== id || starsi.web !== web || starsi.formular !== formular || !stejnaPole(starsi.pole) ||
    klic.startsWith('podezrele/') || (Array.isArray(starsi.odmitnute) && starsi.odmitnute.length > 0)
  ) return false;
  const vstupni = vstupSoubory.filter((v) => v.soubor.size > 0 || v.soubor.name);
  const prilohyStare = Array.isArray(starsi.prilohy) ? starsi.prilohy : [];
  if (!vstupni.length && !prilohyStare.length) return true;
  if (!form.files || vstupni.length !== prilohyStare.length) return false;
  for (let i = 0; i < vstupni.length; i++) {
    const v = vstupni[i];
    const f = prilohyStare[i] as PrilohaZaznam;
    if (!form.files.pole.includes(v.pole)) return false;
    const { data } = await v.nacti();
    const pripona = signatura(data);
    if (!pripona || !(form.files.typy || Object.keys(TYPY)).includes(pripona)) return false;
    if (f.pole !== v.pole || f.nazev !== nazev(v.soubor.name, pripona) || f.typ !== TYPY[pripona] || f.bajtu !== data.byteLength) return false;
    const objekt = await bucket.get(f.klic);
    if (!objekt || objekt.size !== data.byteLength) return false;
    const stareBajty = new Uint8Array(await objekt.arrayBuffer());
    if (stareBajty.some((b, j) => b !== data[j])) return false;
  }
  return true;
}
