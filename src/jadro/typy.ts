import type { Limity } from './limity';
import type { Texty } from './texty';
import type { Odmitnuty, PrilohaZaznam } from './prilohy';

export type FieldType = 'text' | 'email' | 'phone' | 'choice' | 'number' | 'consent';
export interface Field {
  type: FieldType;
  required: boolean;
  max: number;
}
export interface Form {
  title: string;
  fields: Record<string, Field>;
  /** Přílohy jen tam, kde je formulář má: povolená pole, nejvýš `max` souborů a `mb` MB celkem (≤ 18). */
  files?: { pole: string[]; max: number; mb: number; typy?: ('pdf' | 'jpg' | 'png' | 'webp' | 'heic')[] };
}
export interface TextPotvrzeni { predmet: string; nadpis: string; odstavce: string[] }
export interface Vzhled {
  hlavicka: string; akcent: string; /** Tečka za názvem, když akcent na hlavičce zaniká. */ tecka?: string;
  /** Podoba podle webu: pozadí kolem karty, linka karty, podklad bloků a zaoblení rohů karty v px. */
  pozadi?: string; okraj?: string; plocha?: string; roh?: number;
}

export interface Site {
  jazyk?: 'cs' | 'en';
  texty?: Partial<Texty>;
  vzhled?: Vzhled;
  popisky?: Record<string, string>;
  hodnoty?: Record<string, Record<string, string>>;
  limity?: Partial<Limity>;
  id: string;
  title: string;
  /** Povolené domény (hlavička Origin, jen https). */
  hosts: string[];
  /** Identifikátor nastavení Turnstile. */
  turnstile: string;
  /** E-mail týmu (zobrazuje se i návštěvníkovi v chybové hlášce). */
  team: string;
  /** Další příjemci e-mailu týmu. */
  kopie?: string[];
  /** Dev web (zatím ne na ostro): odesílatel smí být na nadřazené doméně hostu. */
  dev?: boolean;
  /** Odesílatel všech e-mailů webu. */
  from: string;
  /** Kopie podání do Google Tabulky.
   * `test` jsou hosty, jejichž podání se v tabulce označí jako dev. Bez secrets je zápis vypnutý. */
  tabulka?: { klic: string; test?: string[] };
  /** Potvrzení návštěvníkovi e-mailem: jen po ověřeném podání, s denními limity.
   * `formulare` určuje, po kterých formulářích se posílá, a jeho text. Údaje z formuláře se v něm neopisují. */
  potvrzeni?: { kontakt: { email: string; telefon: string }; formulare: Record<string, TextPotvrzeni> };
  forms: Record<string, Form>;
}

/** `podezrele` mají jen podání uložená do 7. 12. 2026 (vyplněná past); nová podání ho už nedostávají. */
export type Stav = 'overeno' | 'neovereno' | 'podezrele';
export interface Podani {
  id: string;
  web: string;
  formular: string;
  prijato_utc: string;
  prijato_praha: string;
  stav: Stav;
  turnstile: string;
  pole: Record<string, string>;
  stranka: string;
  prilohy?: PrilohaZaznam[];
  odmitnute?: Odmitnuty[];
  /** `zaloha`: podání přišlo přes zálohu při výpadku úložiště (náhradní cesta, proto neověřené a bez příloh). */
  cesta?: 'zaloha';
  /** Skrytá past fg_hp byla vyplněná. Jen poznámka (často automatické vyplňování prohlížeče), o stavu rozhoduje Turnstile. */
  past?: 'vyplnena';
}
