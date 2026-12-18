/** Kalendářní den a hodina podle pražského času. */
export const den = (ms: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(ms);
export const prahaCas = (ms: number) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague', dateStyle: 'short', timeStyle: 'medium' }).format(ms);
export const hodina = (ms: number) =>
  Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', hourCycle: 'h23' }).format(ms));
/** O půlnoci UTC je v Praze 1 nebo 2 h, ještě před případnou změnou času. */
export function pulnoc(d: string) {
  const utc = Date.parse(d + 'T00:00:00Z');
  return utc - hodina(utc) * 3_600_000;
}
/** Předchozí kalendářní den k datu RRRR-MM-DD. */
export const predchozi = (d: string) => new Date(Date.parse(d + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
/** Následující kalendářní den k datu RRRR-MM-DD. */
export const nasledujici = (d: string) => new Date(Date.parse(d + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);

export type Cekej = (ms: number) => Promise<void>;
export const pauza: Cekej = ms => new Promise(hotovo => { setTimeout(hotovo, ms); });

export async function sLhutou<T>(p: Promise<T> | ((signal: AbortSignal) => Promise<T>), ms = 5000) {
  let casovac: ReturnType<typeof setTimeout> | undefined;
  const rizeni = typeof p === 'function' ? new AbortController() : undefined;
  try {
    const lhuta = new Promise<never>((_, chyba) => {
      casovac = setTimeout(() => {
        rizeni?.abort();
        chyba(new Error('timeout'));
      }, ms);
    });
    return await Promise.race([typeof p === 'function' ? p(rizeni!.signal) : p, lhuta]);
  } finally {
    clearTimeout(casovac);
  }
}

// Číselný začátek dávky může být z jiných hodin než Date.now().
export function casDavky(zacatek: number, hodiny: () => number) {
  const od = hodiny();
  return () => zacatek + (hodiny() - od);
}
