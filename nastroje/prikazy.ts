import type { Ukol } from '../src/jadro/podani';
import { sha256 } from '../src/jadro/prilohy';
import { ChybaPrevodu, obsah, platneId, sluc, type Zaznam } from '../src/uloziste/prevod';
import { bajty, bezpecneId, denPodani, snimek, zeZalohy, type Hlas, type Objekt } from './archiv';

export type { Objekt };
export interface UlozistePrechodu {
  ziveKopie?: boolean;
  overWeb(zalozit: boolean): Promise<void>;
  zdroj(): AsyncIterable<Objekt>;
  seznam(): AsyncIterable<string>;
  nacti(id: string): Promise<(Zaznam & { zdroj?: string }) | undefined>;
  vloz(r: Zaznam): Promise<string>;
  soubor(klic: string): Promise<Uint8Array<ArrayBuffer> | null>;
  pridej(klic: string, data: Uint8Array<ArrayBuffer>, typ: string): Promise<boolean>;
  prehraj(id: string, druh: Ukol, zapsat: boolean): Promise<boolean>;
  zavri?(): void;
}

function argumenty([akce, ...args]: string[]) {
  if (!['export', 'import', 'porovnej', 'prehraj'].includes(akce)) return;
  const povinne = ['--web', '--adresar'];
  if (akce === 'export' || akce === 'import') povinne.push('--archiv');
  if (akce === 'prehraj') povinne.push('--id', '--ukol');
  const hodnoty = new Map<string, string>();
  let zapis = false;
  while (args.length) {
    const k = args.shift()!;
    if (k === '--zapis' && !zapis && akce !== 'porovnej') { zapis = true; continue; }
    const v = args.shift();
    if (!povinne.includes(k) || hodnoty.has(k) || !v?.trim() || v.startsWith('-')) return;
    hodnoty.set(k, v);
  }
  if (hodnoty.size !== povinne.length) return;
  const web = hodnoty.get('--web')!, id = hodnoty.get('--id')!, ukol = hodnoty.get('--ukol') as Ukol;
  if (!/^[a-z0-9-]{1,40}$/.test(web) || (akce === 'prehraj' &&
    (!platneId(id) || !['tym', 'potvrzeni', 'tabulka'].includes(ukol)))) return;
  return { akce, web, id, ukol, zapis, adresar: hodnoty.get('--adresar')!, archiv: hodnoty.get('--archiv')! };
}
export type Parametry = NonNullable<ReturnType<typeof argumenty>>;

async function prenos(u: UlozistePrechodu, p: Parametry, vypis: (s: string) => void) {
  const { akce, web, archiv, zapis } = p;
  if (akce === 'prehraj') {
    await u.overWeb(false);
    const ok = await u.prehraj(p.id, p.ukol, zapis);
    vypis([web, p.id, p.ukol, ok ? (zapis ? 'zarazeno' : 'lze-prehrat') : 'nelze-prehrat'].join(' '));
    return ok ? 0 : 1;
  }
  let chyby = 0;
  const hlas: Hlas = (d, id, kod) => {
    chyby++;
    vypis([web, /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '?', bezpecneId(id), kod].join(' '));
  };
  const zdroj = akce === 'import' ? zeZalohy(archiv, web, hlas) : u.zdroj();
  const { zaznamy, pocty, bezEmailu } = await snimek(web, zdroj, hlas, akce === 'export' && zapis ? archiv : undefined);
  vypis(web + ' ' + JSON.stringify(pocty));
  // Živá kopie i import mají v D1 zdroj „import“. Stav pošty se po vložení už nesynchronizuje.
  const posta = (d: string, id: string, kod: string, zdroj = 'import') => {
    if (akce === 'porovnej' && !u.ziveKopie && zdroj === 'import') hlas(d, id, kod);
    else vypis([web, d, bezpecneId(id), 'info-email', kod === 'lisi-se-email' ? 'jiny-stav' : kod].join(' '));
  };
  for (const id of bezEmailu) posta(denPodani(zaznamy.get(id)!), id, 'chybi-metadata-email');
  if (akce === 'export') return chyby ? 1 : 0;
  await u.overWeb(akce === 'import' && zapis);
  const dny = new Map<string, number>();
  for (const [id, r] of zaznamy) {
    const d = denPodani(r);
    dny.set(d, (dny.get(d) ?? 0) + 1);
    try {
      const stary = await u.nacti(id);
      if (stary && !bezEmailu.has(id) && stary.email !== r.email) posta(d, id, 'lisi-se-email', stary.zdroj);
      if (!stary && akce === 'porovnej') { hlas(d, id, 'chybi'); continue; }
      if (stary && akce === 'porovnej' && await obsah(stary) !== await obsah(r)) { hlas(d, id, 'lisi-se'); continue; }
      if (akce !== 'import') continue;
      if (stary) sluc(stary, r);
      for (const [i, f] of (r.podani.prilohy ?? []).entries()) {
        const drive = await u.soubor(f.klic);
        if (drive && await sha256(drive) !== r.otisky[i]) throw new ChybaPrevodu('kolize-prilohy');
        if (!drive && zapis && !await u.pridej(f.klic, await bajty(archiv, r.otisky[i]), f.typ)) {
          const nyni = await u.soubor(f.klic);
          if (!nyni || await sha256(nyni) !== r.otisky[i]) throw new ChybaPrevodu('kolize-prilohy');
        }
      }
      if (zapis && (!stary || await obsah(stary) !== await obsah(r))) await u.vloz(r);
    } catch (e) {
      hlas(d, id, e instanceof ChybaPrevodu ? e.message : 'chyba-uloziste');
    }
  }
  if (akce === 'porovnej') {
    for await (const id of u.seznam()) if (!zaznamy.has(id)) {
      const navic = await u.nacti(id);
      if (navic) hlas(denPodani(navic), id, 'navic');
    }
  }
  for (const [d, n] of [...dny].sort()) vypis([web, d, 'podani', n].join(' '));
  return chyby ? 1 : 0;
}

export async function prikaz(args: string[], otevri: (p: Parametry) => Promise<UlozistePrechodu>, vypis = console.log) {
  const p = argumenty(args);
  if (!p) { vypis('Neplatné nebo chybějící argumenty. Viz docs/OPERATIONS.md.'); return 2; }
  vypis(p.zapis ? 'Zápis' : 'Suchý běh');
  try {
    const u = await otevri(p);
    try { return await prenos(u, p, vypis); }
    finally { u.zavri?.(); }
  } catch {
    vypis('Chyba úložiště nebo neplatný archiv.');
    return 2;
  }
}
