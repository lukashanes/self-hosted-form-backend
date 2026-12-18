import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { den } from '../src/jadro/cas';
import { sha256 } from '../src/jadro/prilohy';
import { pokus } from '../src/soubory/sirotci';
import { ChybaPrevodu, obsah, otiskJson, platneId, preved, type Zaznam } from '../src/uloziste/prevod';

export interface Objekt {
  klic: string;
  meta: Record<string, string>;
  zaloha?: { id: string; stav: string };
  data: Uint8Array<ArrayBuffer>;
}
type Polozka = Omit<Objekt, 'data'> & { otisk: string; bajtu: number };
export type Hlas = (den: string, id: string, duvod: string) => void;
export const slozky = (web: string) => [
  'podani/' + web, 'podezrele/' + web, 'prilohy/' + web, 'nouzove/' + web + '/ceka', 'nouzove/' + web + '/vadne',
];

export async function bajty(adresar: string, otisk: string) {
  if (!/^[0-9a-f]{64}$/.test(otisk)) throw Error('neplatny-otisk');
  const data = await readFile(join(adresar, otisk));
  if (await sha256(data) !== otisk) throw Error('nesedi-otisk');
  return data;
}

export async function* zeZalohy(adresar: string, web: string, hlas: Hlas): AsyncGenerator<Objekt> {
  const { otisk, ...m } = JSON.parse(await readFile(join(adresar, 'manifest.json'), 'utf8'));
  if (m.verze !== 1 || m.web !== web || await otiskJson(m) !== otisk) throw Error('neplatny-manifest');
  let vadne = false;
  for (const o of m.objekty as Polozka[]) {
    let data;
    try {
      data = await bajty(adresar, o.otisk);
      if (data.length !== o.bajtu) throw Error('nesedi-delka');
    } catch {
      const [, , d, soubor] = o.klic.split('/');
      hlas(d, o.zaloha?.id ?? soubor?.replace(/(-zaloha)?\.json$/, '') ?? '', 'poskozeny-archiv');
      vadne = true;
      continue;
    }
    yield { klic: o.klic, meta: o.meta, ...(o.zaloha ? { zaloha: o.zaloha } : {}), data };
  }
  if (vadne) throw Error('poskozeny-archiv');
}

// Soubory zpracováváme postupně. V paměti zůstávají jen texty a otisky.
export async function snimek(web: string, zdroj: AsyncIterable<Objekt>, hlas: Hlas, adresar?: string) {
  if (adresar) await mkdir(adresar, { mode: 0o700 });
  const objekty: Polozka[] = [], texty: Objekt[] = [];
  const ulozene = new Set<string>(), soubory = new Map<string, Polozka>();
  let zaloha = 0;
  for await (const { data, ...o } of zdroj) {
    const otisk = await sha256(data);
    const polozka = { ...o, otisk, bajtu: data.byteLength };
    objekty.push(polozka);
    if (adresar && !ulozene.has(otisk)) {
      await writeFile(join(adresar, otisk), data, { flag: 'wx', mode: 0o600 });
      ulozene.add(otisk);
    }
    if (o.zaloha) zaloha++;
    if (o.klic.startsWith('prilohy/') && !o.zaloha) soubory.set(o.klic, polozka);
    else texty.push({ ...o, data });
  }

  const zaznamy = new Map<string, Zaznam>(), pouzite = new Set<string>();
  const bezEmailu = new Set<string>();
  for (const o of texty) {
    const [, , d, soubor] = o.klic.split('/');
    if (o.klic.startsWith('nouzove/' + web + '/')) {
      if (d === 'ceka' && (!o.data.length || o.meta.mazani)) continue;
      const id = soubor?.slice(0, 36) ?? '';
      let datum = '?';
      try { datum = den(Date.parse(JSON.parse(new TextDecoder().decode(o.data)).podani.prijato_utc)); } catch {}
      hlas(datum, id, d === 'ceka' ? 'nouzova-ceka' : 'nouzova-vadna');
      continue;
    }
    const id = o.zaloha?.id ?? soubor?.replace(/(-zaloha)?\.json$/, '') ?? '';
    try {
      const r = await preved(web, o.klic, o.data, o.meta, async k => {
        const f = soubory.get(k);
        if (!f) throw new ChybaPrevodu('chybi-priloha');
        return f;
      }, !!o.zaloha);
      if (id !== r.podani.id) throw new ChybaPrevodu('nesouhlasi-id');
      const drive = zaznamy.get(id);
      // Po obnově bývá tentýž požadavek v R2 i v záloze. Manifest zachovává oba originály.
      if (drive && await obsah(drive) !== await obsah(r)) {
        const stejnyText = o.zaloha && drive.otisk === r.otisk && drive.podani.formular === r.podani.formular &&
          await otiskJson(drive.podani.pole) === await otiskJson(r.podani.pole) && !r.otisky.length;
        if (!stejnyText) throw new ChybaPrevodu('kolize-id');
      }
      if (!drive) {
        zaznamy.set(id, r);
        if (o.meta.email == null) bezEmailu.add(id);
      }
      for (const f of r.podani.prilohy ?? []) pouzite.add(f.klic);
    } catch (e) {
      hlas(d, id, e instanceof ChybaPrevodu ? e.message : 'neplatny-zaznam');
    }
  }
  for (const k of soubory.keys()) if (!pouzite.has(k)) {
    const [, , d, id] = k.split('/');
    // Po sloučení může týden zůstat druhý pokus se stejnými bajty i názvem objektu.
    const r = zaznamy.get(id);
    if (pokus.test(k) && r?.podani.prilohy?.some((f, i) =>
      f.klic.split('/').at(-1) === k.split('/').at(-1) && r.otisky[i] === soubory.get(k)!.otisk)) continue;
    hlas(d, id, 'navic-priloha');
  }
  const pocty = { podani: zaznamy.size, prilohy: soubory.size, zaloha, objekty: objekty.length };
  const manifest = { verze: 1, web, pocty, objekty };
  if (adresar) await writeFile(join(adresar, 'manifest.json'), JSON.stringify({ ...manifest, otisk: await otiskJson(manifest) }),
    { flag: 'wx', mode: 0o600 });
  return { zaznamy, pocty, bezEmailu };
}

export const bezpecneId = (id: string) => platneId(id) ? id : 'nezname-id';
export const denPodani = (r: Zaznam) => den(Date.parse(r.podani.prijato_utc));
