// Přílohy: jen na povolených polích formuláře, typ podle signatury obsahu, neověřené podání nikdy do e-mailu.
import { VYCHOZI_LIMITY } from './limity';
import type { Form, Stav } from './typy';

export const TYPY = { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic' } as const;
export type Pripona = keyof typeof TYPY;
export const MB = 1024 * 1024;
/** Nejvýš tolik MB příloh na podání: base64 v e-mailu musí zůstat pod 25 MiB. */
export const MAX_MB = 18;
/** Neověřená podání s přílohami za den a web. Nad limit se text uloží a soubory zahodí. */
export const LIMIT_PRILOH_NEOVERENYCH = VYCHOZI_LIMITY.prilohy;
const HEIF = ['heic', 'heix', 'hevc', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'];

export interface Vstup { pole: string; soubor: File; nacti: () => Promise<{ data: Uint8Array<ArrayBuffer>; otisk: string }> }
export interface Soubor { pole: string; nazev: string; pripona: Pripona; data: Uint8Array<ArrayBuffer>; otisk: string }
export interface Odmitnuty { nazev: string; duvod: 'pole' | 'typ' | 'pocet' | 'velikost' | 'limit' | 'uloziste' }
export interface PrilohaZaznam { pole: string; nazev: string; typ: string; bajtu: number; klic: string }

export async function sha256(data: BufferSource): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function vstupSouboru(pole: string, soubor: File): Vstup {
  let obsah: ReturnType<Vstup['nacti']> | undefined;
  return {
    pole, soubor,
    nacti: () => obsah ??= soubor.arrayBuffer().then(async (bajty) => ({ data: new Uint8Array(bajty), otisk: await sha256(bajty) })),
  };
}

/** Typ souboru podle prvních bajtů. Prohlížečem udaný typ ani přípona se nepoužívají. */
export function signatura(b: Uint8Array): Pripona | null {
  const a = (i: number, j: number) => String.fromCharCode(...b.subarray(i, j));
  if (b.length >= 5 && a(0, 5) === '%PDF-') return 'pdf';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 8 && b[0] === 0x89 && a(1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
  if (b.length >= 12 && a(0, 4) === 'RIFF' && a(8, 12) === 'WEBP') return 'webp';
  if (b.length >= 12 && a(4, 8) === 'ftyp' && HEIF.includes(a(8, 12))) return 'heic';
  return null;
}

const ZAKAZANE = new RegExp('[\\x00-\\x1F\\x7F-\\x9F<>:"/\\\\|?*' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');
/** Název pro e-mail a záznam: bez cest a řídicích znaků, nejvýš 100 znaků, přípona podle skutečného typu. */
/** Původní název bez cest a řídicích znaků, nejvýš 90 znaků (i pro odmítnuté soubory v e-mailu a odpovědi). */
export const cisty = (puvodni: string) => (puvodni.normalize('NFC').split(/[\\/]/).pop() || '').replace(ZAKAZANE, '').trim().slice(0, 90);
export function nazev(puvodni: string, pripona: Pripona) {
  const zaklad = cisty(puvodni).replace(/\.[^.]{1,8}$/, '').trim();
  return `${zaklad || 'priloha'}.${pripona}`;
}

/** Vybere přílohy k uložení. Pořadí kontrol: stav podání, denní limit neověřených, pole, počet, typ, součet MB. */
export async function vyber(form: Form, vstup: Vstup[], stav: Exclude<Stav, 'podezrele'>, neoverenychSPrilohami: number, limit = LIMIT_PRILOH_NEOVERENYCH) {
  const prijate: Soubor[] = [];
  const odmitnute: Odmitnuty[] = [];
  const pravidla = form.files;
  // Prázdný vstup bez souboru se ignoruje, pojmenovaný prázdný soubor se odmítne (návštěvník to uvidí).
  const soubory = vstup.filter((v) => v.soubor.size > 0 || v.soubor.name);
  const jmeno = (v: Vstup) => cisty(v.soubor.name) || 'priloha';
  if (!pravidla) return { prijate, odmitnute: soubory.map((v) => ({ nazev: jmeno(v), duvod: 'pole' as const })) };
  const nadLimit = stav === 'neovereno' && neoverenychSPrilohami >= limit;
  const limitBajtu = Math.min(pravidla.mb, MAX_MB) * MB;
  let celkem = 0;
  for (const v of soubory) {
    const odmitni = (duvod: Odmitnuty['duvod']) => odmitnute.push({ nazev: jmeno(v), duvod });
    if (nadLimit) { odmitni('limit'); continue; }
    if (!pravidla.pole.includes(v.pole)) { odmitni('pole'); continue; }
    if (prijate.length >= pravidla.max) { odmitni('pocet'); continue; }
    const { data, otisk } = await v.nacti();
    const pripona = signatura(data);
    if (!pripona || !(pravidla.typy || Object.keys(TYPY)).includes(pripona)) { odmitni('typ'); continue; }
    if (celkem + data.byteLength > limitBajtu) { odmitni('velikost'); continue; }
    celkem += data.byteLength;
    prijate.push({ pole: v.pole, nazev: nazev(v.soubor.name, pripona), pripona, data, otisk });
  }
  return { prijate, odmitnute };
}

export const DUVOD: Record<Odmitnuty['duvod'], string> = {
  pole: 'formulář tu přílohu nepřijímá',
  typ: 'nepodporovaný nebo prázdný soubor, povolené jsou PDF, JPG, PNG, WebP a HEIC',
  pocet: 'příliš mnoho souborů',
  velikost: 'přílohy dohromady překračují povolenou velikost',
  limit: 'přílohy nyní nelze přijmout',
  uloziste: 'příloha se kvůli dočasnému výpadku úložiště neuložila',
};
