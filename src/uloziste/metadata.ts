import { bajty } from '../jadro/nahled';
import { sLhutou } from '../jadro/cas';
import type { Odmitnuty } from '../jadro/prilohy';

export type OdmitnuteSoubory = Odmitnuty[] & { celkem?: number };

/** Seznam odmítnutých souborů do metadat: nejvýš 5 položek a 400 bajtů, vždy platný JSON (raději méně položek než nic). */
export function odmitnutoMeta(seznam: { nazev: string; duvod: string }[]) {
  const polozky = seznam.slice(0, 5).map((o): [string, string, number?] => [bajty(o.nazev, 60), o.duvod]);
  while (polozky.length) {
    // Starší čtečka si z každé položky vezme jen název a důvod.
    if (polozky.length < seznam.length) polozky[0][2] = seznam.length;
    const json = JSON.stringify(polozky);
    if (new TextEncoder().encode(json).byteLength <= 400) return json;
    polozky.pop();
  }
}

export function odmitnuteSoubory(meta?: Record<string, string>): OdmitnuteSoubory {
  try {
    const seznam = JSON.parse(meta?.odmitnuto || '[]') as [string, Odmitnuty['duvod'], number?][];
    const soubory: OdmitnuteSoubory = seznam.map(([nazev, duvod]) => ({ nazev, duvod }));
    const celkem = seznam[0]?.[2];
    if (celkem && Number.isSafeInteger(celkem) && celkem > soubory.length) soubory.celkem = celkem;
    return soubory;
  } catch {
    return [];
  }
}

export async function odmitnuteZR2(bucket: R2Bucket, objekt: R2Object) {
  const soubory = odmitnuteSoubory(objekt.customMetadata);
  if (soubory.celkem || !soubory.length) return soubory;
  // Starší metadata neobsahují počet. Výpadek dočtení nesmí zrušit potvrzenku.
  try {
    const data = await sLhutou(bucket.get(objekt.key).then(o => o?.etag === objekt.etag ? o.arrayBuffer() : undefined));
    if (data) {
      const p = JSON.parse(new TextDecoder().decode(data));
      if (Array.isArray(p.odmitnute) && p.odmitnute.length > soubory.length) soubory.celkem = p.odmitnute.length;
    }
  } catch {}
  return soubory;
}
