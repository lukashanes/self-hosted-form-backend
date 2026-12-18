import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { linux, pripravServer } from '../nastroje/nasad-server';
import { spoustej } from '../nastroje/spoustec';
import { sestav } from '../nastroje/vydani';
import { disk } from '../src/soubory/disk';
import { web } from './databaze';

let dir: string;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it('spouštěč začne obrazem, přepne na svazek a vrátí se k obrazu', async () => {
  dir = await mkdtemp(resolve('TEST-'));
  const koren = join(dir, 'verze'), obraz = join(dir, 'obraz'), nova = join(koren, 'TEST-nova');
  const log = join(dir, 'beh');
  for (const [cesta, jmeno] of [[obraz, 'obraz'], [nova, 'nova']]) {
    await mkdir(cesta, { recursive: true });
    await writeFile(join(cesta, 'server.mjs'), `
      import { appendFileSync } from 'node:fs';
      const zapis = s => appendFileSync(${JSON.stringify(log)}, s);
      process.on('SIGTERM', () => setTimeout(() => { zapis('-'); process.exit(0); }, 100));
      setInterval(() => {}, 500);
      zapis('${jmeno}');`);
  }
  const cil = linux(koren, 'test', 8080, 'TEST', true);
  expect(await cil.stav()).toBe(obraz);
  const stop = new AbortController();
  const beh = spoustej(koren, stop.signal);
  const cti = () => readFile(log, 'utf8');
  const konec = process.platform === 'win32' ? '' : '-';
  try {
    await vi.waitFor(async () => expect(await cti()).toBe('obraz'), { timeout: 2500 });
    await cil.prepni(nova);
    expect(await cil.stav()).toBe(nova);
    await vi.waitFor(async () => expect(await cti()).toBe('obraz' + konec + 'nova'), { timeout: 2500 });
    // Windows nepřejmenuje junction přes existující junction. Na Linuxu ověříme i atomickou náhradu.
    if (process.platform === 'win32') await rm(join(koren, 'aktivni'));
    await cil.prepni(obraz);
    await vi.waitFor(async () => expect(await cti()).toBe('obraz' + konec + 'nova' + konec + 'obraz'), { timeout: 2500 });
  } finally { stop.abort(); await beh; }
  await rm(join(koren, 'aktivni'));
  await symlink(dir, join(koren, 'aktivni'), 'junction');
  await expect(cil.stav()).rejects.toThrow('odkaz-mimo-verze');
}, 10000);

it('zkouška skutečného balíku čte jen totožnost, ověří disk, web a verzi, skončí bez příjmu', async () => {
  dir = await mkdtemp(resolve('TEST-'));
  const verze = '4.1.0', cesta = await pripravServer(dir, JSON.parse(await sestav(verze, 'TEST', 'TEST')));
  const pg = join(dir, 'node_modules', 'pg');
  await mkdir(pg, { recursive: true });
  await writeFile(join(pg, 'package.json'), '{"type":"module","main":"index.js"}');
  await writeFile(join(pg, 'index.js'), `export class Pool {
    on() {}
    async query(sql) {
      if (!/^SELECT web, uuid FROM totoznost/.test(sql)) throw Error('TEST-zapis');
      return { rows: [{ web: 'test', uuid: 'TEST-uuid' }] };
    }
    async end() {}
  }`);
  const json = join(dir, 'web.json');
  await writeFile(json, JSON.stringify(web));
  for (const [k, v] of Object.entries({ WEB_JSON: json, SOUBORY: dir, PGHOST: 'example.com', PGDATABASE: 'TEST',
    PGUSER: 'TEST', PGPASSWORD: 'TEST', S3_ENDPOINT: '', SMTP_PASSWORD: '', LIMIT_IP: '', BRANA_WEB: 'test' })) vi.stubEnv(k, v);
  const cil = linux(dir, 'test', 8080, 'TEST');
  const zkouska = (v = verze) => cil.vyzkousej!(cesta, v);
  await expect(zkouska()).rejects.toThrow('zkouska-serveru');
  await disk(dir).put('totoznost/test', 'TEST-uuid');
  await expect(zkouska()).resolves.toBeUndefined();
  vi.stubEnv('LIMIT_IP', '-1');
  await expect(zkouska()).rejects.toThrow('zkouska-serveru');
  vi.stubEnv('LIMIT_IP', '');
  await expect(zkouska('4.1.1')).rejects.toThrow('zkouska-serveru');
  await expect(linux(dir, 'test-jiny', 8080, 'TEST').vyzkousej!(cesta, verze)).rejects.toThrow('zkouska-serveru');
  await disk(dir).put('totoznost/test', 'TEST-jine');
  await expect(zkouska()).rejects.toThrow('zkouska-serveru');
  await writeFile(join(cesta, 'server.mjs'), 'throw Error("TEST-tajne")');
  await expect(zkouska()).rejects.toThrow('zkouska-serveru');
  await writeFile(join(cesta, 'server.mjs'), 'process.exit(0)');
  await expect(zkouska()).rejects.toThrow('zkouska-serveru');
}, 10000);

it('Compose rozliší změnu odkazu od spuštění procesu', async () => {
  dir = await mkdtemp(resolve('TEST-'));
  const koren = join(dir, 'verze'), nova = join(koren, 'TEST-nova');
  await mkdir(nova, { recursive: true });
  await writeFile(join(nova, 'server.mjs'), 'setInterval(() => {}, 500);');
  const cil = linux(koren, 'test', 8080, 'TEST', true);
  await cil.prepni(nova);
  expect(await cil.spusten!(nova)).toBe(false);
  const stop = new AbortController(), beh = spoustej(koren, stop.signal);
  try {
    await vi.waitFor(async () => expect(await cil.spusten!(nova)).toBe(true), { timeout: 2500 });
  } finally { stop.abort(); await beh; }
  expect(await cil.spusten!(nova)).toBe(false);
});
