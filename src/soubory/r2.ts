import { sLhutou } from '../jadro/cas';
import type { Soubory } from './rozhrani';
import { TYPY, type PrilohaZaznam, type Soubor, type Odmitnuty } from '../jadro/prilohy';
import type { Podani } from '../jadro/typy';

/** Přílohy před záznamem. Při výpadku zůstane text a seznam chybějících souborů. */
export async function ulozPrilohy(bucket: Soubory | undefined, p: Podani, dnes: string, prijate: Soubor[], odmitnute: Odmitnuty[], slozka = ''): Promise<Podani> {
  const { id, stav } = p;
  const prilohy: PrilohaZaznam[] = prijate.map((f, i) => ({
    pole: f.pole, nazev: f.nazev, typ: TYPY[f.pripona], bajtu: f.data.byteLength,
    klic: `prilohy/${p.web}/${dnes}/${id}/${slozka}${i + 1}-${f.otisk}.${f.pripona}`,
  }));
  if (prilohy.length) {
    const zapsane: string[] = [];
    try {
      if (!bucket) throw Error('nedostupne-uloziste');
      const zapisy = prilohy.map((f, i) => bucket.put(f.klic, prijate[i].data, {
        onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: f.typ }, customMetadata: { id, stav },
      }).then(o => {
        if (slozka && !o) throw Error('obsazena-priloha');
        if (o) zapsane.push(f.klic);
      }));
      if (slozka) {
        const vysledky = await sLhutou(Promise.allSettled(zapisy), 15_000);
        if (vysledky.some(x => x.status === 'rejected')) throw Error('zapis-prilohy');
      } else await sLhutou(Promise.all(zapisy), 15_000);
    } catch {
      // Jen databázová cesta má pro každý pokus vlastní složku.
      if (slozka && zapsane.length) await bucket?.delete(zapsane).catch(() => console.warn('uklid-priloh'));
      odmitnute = [...odmitnute, ...prijate.map((f) => ({ nazev: f.nazev, duvod: 'uloziste' as const }))];
      prilohy.length = 0;
    }
  }
  const { past, ...zaklad } = p;
  return { ...zaklad, ...(prilohy.length ? { prilohy } : {}), ...(odmitnute.length ? { odmitnute } : {}), ...(past ? { past } : {}) };
}

export async function nactiPrilohu(bucket: Soubory, f: PrilohaZaznam) {
  const objekt = await bucket.get(f.klic);
  if (!objekt || objekt.size !== f.bajtu) throw new Error('priloha-v-r2');
  return new Uint8Array(await objekt.arrayBuffer());
}
