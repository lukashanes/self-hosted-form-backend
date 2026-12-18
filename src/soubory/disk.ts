import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pauza } from 'node:timers/promises';
import type { Objekt, Soubory } from './rozhrani';

const kod = (e: unknown) => (e as NodeJS.ErrnoException).code;
const cast = (s: string) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,180}$/.test(s) && !s.endsWith('.') &&
  !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s);

export function disk(adresar: string): Soubory & { uklidDocasne(ted: number): Promise<void> } {
  const koren = resolve(adresar);
  async function cesta(key: string, vytvor = false) {
    const casti = key.split('/');
    if (!casti.every(cast)) throw Error('neplatna-cesta');
    let dir = koren;
    if (vytvor) await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const jmeno of casti.slice(0, -1)) {
      dir = join(dir, jmeno);
      if (vytvor) await mkdir(dir, { mode: 0o700 }).catch(e => { if (kod(e) !== 'EEXIST') throw e; });
      if (!(await lstat(dir)).isDirectory()) throw Error('neplatny-adresar');
    }
    const soubor = join(dir, casti.at(-1)!);
    const info = await lstat(soubor).catch(e => { if (kod(e) !== 'ENOENT') throw e; });
    if (info && !info.isFile()) throw Error('neplatny-soubor');
    return soubor;
  }

  // Jediný soubor obsahuje záhlaví a původní bajty. Přejmenování zveřejní obojí najednou.
  async function cti(key: string, telo: boolean) {
    let f;
    try { f = await open(await cesta(key), 'r'); }
    catch (e) { if (kod(e) === 'ENOENT') return null; throw e; }
    try {
      const buf = Buffer.alloc(8192);
      const { bytesRead } = await f.read(buf, 0, buf.length, 0);
      const konec = buf.subarray(0, bytesRead).indexOf(10);
      if (konec < 1) throw Error('chyba-objektu');
      const { etag, customMetadata } = JSON.parse(buf.toString('utf8', 0, konec));
      const info = await f.stat();
      const meta: Objekt = { key, etag, customMetadata, size: info.size - konec - 1, uploaded: info.mtime };
      const data = telo ? (await f.readFile()).subarray(konec + 1) : undefined;
      return { ...meta, async arrayBuffer() {
        if (!data) throw Error('chybi-telo');
        return Uint8Array.from(data).buffer;
      } };
    } finally { await f.close(); }
  }

  // Prázdná databáze SQLite slouží jen k zamykání svazku. Zámek uvolní i pád procesu.
  async function podZamkem<T>(prace: () => Promise<T>) {
    const zamek = new DatabaseSync(join(koren, '.zamek.sqlite'));
    try {
      for (let i = 0; ; i++) {
        try { zamek.exec('BEGIN IMMEDIATE'); break; }
        catch (e) {
          if ((e as { errcode?: number }).errcode !== 5 || i >= 1000) throw e; // SQLITE_BUSY
          await pauza(10);
        }
      }
      return await prace();
    } finally { zamek.close(); }
  }

  // Uvnitř brány čeká na systémový zámek jen první zápis v řadě.
  let rada = Promise.resolve();
  function zamkni<T>(prace: () => Promise<T>) {
    const zapis = rada.then(() => podZamkem(prace));
    rada = zapis.then(() => {}, () => {});
    return zapis;
  }

  async function zmen<T>(key: string, prace: (cil: string) => Promise<T>) {
    const cil = await cesta(key, true);
    return zamkni(() => prace(cil));
  }

  async function uklid(dir: string, mez: number) {
    for (const f of await readdir(dir, { withFileTypes: true })) {
      const soubor = join(dir, f.name);
      if (f.isDirectory() && cast(f.name)) await uklid(soubor, mez);
      if (!f.isFile() || !/^\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(f.name)) continue;
      await zamkni(async () => {
        const info = await lstat(soubor);
        if (!info.isFile() || info.mtimeMs > mez) return;
        // I při nedokončeném zápisu je před osobními údaji naše značka.
        const zacatek = Buffer.from('{"etag":"' + f.name.slice(1) + '","customMetadata":');
        const data = Buffer.alloc(zacatek.length);
        const souborKeCteni = await open(soubor, 'r');
        try { await souborKeCteni.read(data); }
        finally { await souborKeCteni.close(); }
        if (data.equals(zacatek)) await rm(soubor);
      }).catch(e => { if (kod(e) !== 'ENOENT') throw e; });
    }
  }

  return {
    uklidDocasne: ted => uklid(koren, ted - 86_400_000),
    head: key => cti(key, false),
    get: key => cti(key, true),
    put: (key, data, o = {}) => zmen(key, async cil => {
      const podminka = o.onlyIf;
      if (podminka) {
        const drive = await cti(key, false);
        if (podminka.etagDoesNotMatch === '*' && drive) return null;
        if (podminka.etagMatches !== undefined && drive?.etag !== podminka.etagMatches) return null;
      }
      const etag = crypto.randomUUID(), customMetadata = o.customMetadata ?? {};
      const hlavicka = Buffer.from(JSON.stringify({ etag, customMetadata }) + '\n');
      if (hlavicka.length > 8192) throw Error('velka-metadata');
      const docasny = join(dirname(cil), '.' + etag);
      const bajty = typeof data === 'string' ? Buffer.from(data) : data;
      const f = await open(docasny, 'wx', 0o600);
      try {
        try { await f.writeFile(Buffer.concat([hlavicka, bajty])); await f.sync(); }
        finally { await f.close(); }
        await rename(docasny, cil);
      } catch (e) {
        await rm(docasny, { force: true });
        throw e;
      }
      return { key, etag, customMetadata, uploaded: new Date(), size: bajty.length };
    }),
    async delete(keys) {
      for (const key of [keys].flat()) await zmen(key, cil => rm(cil, { force: true }));
    },
    async list({ prefix = '', startAfter, cursor, limit = 1000 }) {
      const za = cursor || startAfter || '', objects: Objekt[] = [];
      async function projdi(dir: string, zaklad: string) {
        const soubory = await readdir(dir, { withFileTypes: true }).catch(e => {
          if (kod(e) === 'ENOENT') return [];
          throw e;
        });
        const jmeno = (f: typeof soubory[number]) => f.name + (f.isDirectory() ? '/' : '');
        soubory.sort((a, b) => jmeno(a) < jmeno(b) ? -1 : 1);
        for (const f of soubory) {
          if (objects.length > limit) return;
          if (!cast(f.name) || f.isSymbolicLink()) continue;
          const key = zaklad + jmeno(f);
          if (f.isDirectory()) {
            if ((key.startsWith(prefix) || prefix.startsWith(key)) && (key > za || za.startsWith(key)))
              await projdi(join(dir, f.name), key);
          } else if (f.isFile() && key.startsWith(prefix) && key > za) {
            const o = await cti(key, false);
            if (o) objects.push(o);
          }
        }
      }
      await projdi(koren, '');
      const truncated = objects.length > limit;
      if (truncated) objects.pop();
      return { objects, truncated, cursor: truncated ? objects.at(-1)?.key : undefined };
    },
  };
}
