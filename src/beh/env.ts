import type { Soubory } from '../soubory/rozhrani';
import type { Site } from '../jadro/typy';

export type Adresa = string | { email: string; name: string };
export interface PrilohaEmailu { content: Uint8Array; filename: string; type: string; disposition: 'attachment' }
export interface Zprava {
  from: Adresa; to: string[]; subject: string; text: string; html?: string; replyTo?: Adresa; attachments?: PrilohaEmailu[];
}
export interface Provoz {
  [key: string]: unknown;
  BUCKET: Soubory;
  EMAIL: { send(zprava: Zprava): Promise<unknown> };
  ADMIN_TO: string;
}

export interface Env {
  [key: string]: unknown;
  BUCKET: R2Bucket;
  EMAIL: SendEmail;
  /** Odesílatel systémových e-mailů bez vazby na web (prázdný ranní souhrn). */
  MAIL_FROM: string;
  ADMIN_TO: string;
  /** Záloha podání při výpadku R2 (migrations/0001_zaloha.sql). Bez vazby se záloha nepoužije a výpadek R2 vrátí 503. */
  ZALOHA?: D1Database;
}

// ID webu smí obsahovat jen malá písmena, čísla a pomlčku.
export function prechod(env: Env, site: Site) {
  const klic = site.id.toUpperCase().replaceAll('-', '_');
  const vazba = env['DB_' + klic] as D1Database | undefined;
  const db = typeof vazba?.prepare === 'function' && typeof vazba.batch === 'function' ? vazba : undefined;
  const volba = env['PRECHOD_' + klic];
  const rezim = volba === 'nove' || (db && (volba === 'dvoji-stare' || volba === 'dvoji-nove')) ? volba : 'stare';
  return { db, rezim, dvojite: volba === 'dvoji-stare' || volba === 'dvoji-nove',
    rozhodujeD1: rezim === 'nove' || rezim === 'dvoji-nove' };
}
