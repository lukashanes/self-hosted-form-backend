import type { Ukol } from '../jadro/podani';
import type { Odmitnuty, Vstup } from '../jadro/prilohy';
import type { Form, Podani } from '../jadro/typy';

export interface Prijem {
  podani: Podani & { stav: 'overeno' | 'neovereno' };
  ukoly: readonly Ukol[];
  otisk: () => Promise<string>;
  form: Form;
  soubory: Vstup[];
}

export type Vysledek =
  | { druh: 'nove' | 'povyseno'; podani: Podani; ukoly: Ukol[]; odmitnute: Odmitnuty[] }
  | { druh: 'duplicita'; odmitnute: Odmitnuty[] }
  | { druh: 'kolize' }
  | { druh: 'kvota' };

export interface Uloziste {
  /** Přílohy předem, podání a jeho úkoly společně v jedné transakci. R2 zatím vrací úkoly k přímému provedení. */
  prijmi(vstup: Prijem): Promise<Vysledek>;
}

export type Proved = (druh: Ukol, podani: Podani, posledni: boolean, otisk: string, signal: AbortSignal) => Promise<boolean>;
export type Upozorni = (druh: string, den: string, odlozeno: number) => Promise<boolean>;
export class NedostupnaDatabaze extends Error {}
export interface Souhrn {
  prijato: number; neovereno: number; limit: number; obnoveno: number; ceka: number; odlozeno: number;
}

export interface Databaze extends Uloziste {
  /** S ID první pokus po odpovědi, bez ID dávka z cronu. */
  odbav(now: number, proved: Proved, id?: string, hodiny?: () => number): Promise<void>;
  obnov(tabulka?: boolean): Promise<void>;
  uklid(now: number): Promise<void>;
  upozorneni(now: number, posli: Upozorni): Promise<void>;
  souhrn(den: string): Promise<Souhrn>;
}
