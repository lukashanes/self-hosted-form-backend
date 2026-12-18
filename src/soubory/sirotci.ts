import type { Soubory } from './rozhrani';
import { nasledujici, predchozi } from '../jadro/cas';

// Jen klíče, které vytváří databázová cesta. Staré přílohy nemají adresář pokusu.
export const pokus = /^prilohy\/[a-z0-9-]+\/\d{4}-\d{2}-\d{2}\/([a-f0-9-]{36})\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/[^/]+$/;
const DEN = 86_400_000;
type Kandidat = { klic: string; id: string; poObnove: boolean };

export async function uklidSirotky(bucket: Soubory, web: string, now: number,
  overZapis: () => Promise<void>, bezOdkazu: (kandidati: Kandidat[]) => Promise<Set<string>>) {
  const zaklad = 'nouzove/' + web + '/';
  const kurzor = zaklad + 'kurzor-priloh';
  const startAfter = (await bucket.head(kurzor))?.customMetadata?.za || undefined;
  const { objects, truncated } = await bucket.list({
    prefix: 'prilohy/' + web + '/', startAfter, limit: 25, include: ['customMetadata'],
  });
  const stare = objects.filter(o => pokus.test(o.key) && o.uploaded?.getTime() <= now - 7 * DEN);
  if (stare.length) {
    const kandidati = stare.map(o => ({ klic: o.key, id: pokus.exec(o.key)![1], poObnove: o.uploaded.getTime() <= now - 35 * DEN }));
    const mozne = await bezOdkazu(kandidati);
    const volne: Kandidat[] = [];
    dalsi: for (const [i, o] of stare.entries()) {
      if (!mozne.has(o.key)) continue;
      const { id } = kandidati[i];
      if (await bucket.head(zaklad + 'ceka/' + id)) continue;
      // I při obnově do prázdné D1 může být jediný platný odkaz v R2.
      const d = o.key.split('/')[2];
      for (const den of [d, predchozi(d), nasledujici(d)]) {
        const puvodni = await bucket.get(`podani/${web}/${den}/${id}.json`);
        if (!puvodni) continue;
        const p = JSON.parse(new TextDecoder().decode(await puvodni.arrayBuffer()));
        if (p.prilohy?.some((f: { klic: string }) => f.klic === o.key)) continue dalsi;
      }
      const vadne = await bucket.list({ prefix: zaklad + 'vadne/' + id + '-', limit: 1, include: ['customMetadata'] });
      if (vadne.objects.length) continue;
      const ted = await bucket.head(o.key);
      if (ted?.etag === o.etag && ted.uploaded?.getTime() === o.uploaded.getTime()) volne.push(kandidati[i]);
    }
    if (volne.length) {
      await overZapis();
      const smazat = [...await bezOdkazu(volne)];
      if (smazat.length) await bucket.delete(smazat);
    }
  }
  if (truncated || startAfter) await bucket.put(kurzor, '', {
    customMetadata: { za: truncated ? objects[objects.length - 1].key : '' },
  });
}
