// Denní limity na web podle pražského času.
export const KVOTA = 1000;
export const KVOTA_ZALOHY = { overeno: 1000, neovereno: 200 };
export const LIMIT_EMAILU = 200;
export const LIMIT_NEOVERENYCH = 20;
export const LIMIT_POTVRZENI = 100;
export const LIMIT_POTVRZENI_ADRESA = 2;
export const STROP_TABULKY = 200;

export const VYCHOZI_LIMITY = {
  podani: KVOTA, emaily: LIMIT_EMAILU, neoverene: LIMIT_NEOVERENYCH,
  potvrzeni: LIMIT_POTVRZENI, naAdresu: LIMIT_POTVRZENI_ADRESA, tabulka: STROP_TABULKY,
  prilohy: 20, zalohaOverene: KVOTA_ZALOHY.overeno, zalohaNeoverene: KVOTA_ZALOHY.neovereno,
  telo: 32 * 1024, ip: 30,
};
export type Limity = typeof VYCHOZI_LIMITY;
export const limity = (site: { limity?: Partial<Limity> }) => ({ ...VYCHOZI_LIMITY, ...site.limity });

export const kvotaZalohy = (l: Limity, stav: 'overeno' | 'neovereno') =>
  stav === 'overeno' ? l.zalohaOverene : l.zalohaNeoverene;
