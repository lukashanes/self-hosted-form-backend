import { pauza, type Cekej } from '../jadro/cas';
import { NesouhlasiWeb } from './totoznost';

/** Text výjimky může obsahovat osobní údaje, do logu jde jen druh chyby. */
export function druhChyby(e: unknown) {
  const zprava = e instanceof Error ? e.message : '';
  if (zprava === 'timeout') return 'lhuta';
  if (/network connection lost/i.test(zprava)) return 'spojeni';
  return /overloaded|reset|internal error/i.test(zprava) ? 'pretizeni' : 'jina';
}

/**
 * D1 po krátkém přerušení spojení opakuje sama jen čtení, zápisy nechává na aplikaci.
 * Krok proto smí proběhnout i podruhé, když se po prvním zápisu ztratila jen odpověď.
 */
export async function opakuj<T>(web: string, krok: () => Promise<T>, cekej: Cekej = pauza, pauzy = [1000, 4000]): Promise<T> {
  for (const ms of pauzy) {
    try {
      return await krok();
    } catch (e) {
      if (e instanceof NesouhlasiWeb) throw e;
      console.warn('databaze-opakovani', web, druhChyby(e));
      await cekej(ms);
    }
  }
  return krok();
}
