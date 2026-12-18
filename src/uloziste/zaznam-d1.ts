import { prahaCas } from '../jadro/cas';
import type { Odmitnuty, PrilohaZaznam } from '../jadro/prilohy';
import type { Podani } from '../jadro/typy';

export interface Radek {
  id: string; formular: string; stav: Podani['stav']; prijato: number; pole: string; stranka: string;
  turnstile: string; past: number; zdroj: string; odmitnute: string; zapis: string; povyseno: number; otisk: string;
}

export function zaznam(web: string, r: Radek, prilohy: PrilohaZaznam[]): Podani {
  const odmitnute: Odmitnuty[] = JSON.parse(r.odmitnute);
  return {
    id: r.id, web, formular: r.formular, stav: r.stav, prijato_utc: new Date(r.prijato).toISOString(),
    prijato_praha: prahaCas(r.prijato), pole: JSON.parse(r.pole), stranka: r.stranka, turnstile: r.turnstile,
    ...(r.past ? { past: 'vyplnena' } : {}), ...(r.zdroj === 'nouzova' || r.zapis.startsWith('zaloha-') ? { cesta: 'zaloha' } : {}),
    ...(prilohy.length ? { prilohy } : {}), ...(odmitnute.length ? { odmitnute } : {}),
  };
}
