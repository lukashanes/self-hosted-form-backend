import { prahaCas } from './cas';
import { sha256 } from './prilohy';
import type { Podani } from './typy';
import type { PlatnyVstup } from './vstup';

export type Overeni = (token: unknown, host: string) => Promise<{ ok: boolean; duvod: string }>;
export type Ukol = 'tym' | 'potvrzeni' | 'tabulka';

/** Ověření mění stav, příjem nezastaví. */
export async function pripravPodani(v: PlatnyVstup, over: Overeni, cas: () => number) {
  const { site, form, formular, id, pole, stranka, past, soubory } = v;
  const ts = await over(v.token, v.host);
  if (!ts.ok) console.warn('turnstile', site.id, ts.duvod);
  const now = cas();
  const podani = {
    id, web: site.id, formular, prijato_utc: new Date(now).toISOString(), prijato_praha: prahaCas(now),
    stav: ts.ok ? 'overeno' : 'neovereno', turnstile: ts.ok ? 'overeno' : `neovereno (${ts.duvod})`,
    pole, stranka, ...(past ? { past: 'vyplnena' as const } : {}),
  } satisfies Podani;
  const ukoly: Ukol[] = ['tym'];
  if (site.potvrzeni) ukoly.push('potvrzeni');
  if (site.tabulka) ukoly.push('tabulka');
  // Podání nad kvótou nemusí číst a počítat otisky souborů.
  return { podani, ukoly, form, soubory, otisk: () => otiskObsahu(v) };
}

// Čas a ověření se při opakování mění. Otisk rozlišuje obsah podání.
async function otiskObsahu({ id, formular, pole, form, soubory: vstupSoubory }: PlatnyVstup) {
  const soubory: [string, string, string][] = [];
  for (const v of vstupSoubory) {
    if (!form.files?.pole.includes(v.pole) || (!v.soubor.size && !v.soubor.name)) continue;
    soubory.push([v.pole, v.soubor.name, (await v.nacti()).otisk]);
  }
  // Třetí prvek byl dřív příznak pasti; zůstává `false`, aby otisky podání uložených před změnou platily dál.
  return sha256(new TextEncoder().encode(JSON.stringify([id, formular, false, pole, soubory])));
}
