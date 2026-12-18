import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { zalohuj, zkopiruj } from '../nastroje/zalohuj';
import { hlidejZalohy } from '../src/beh/server';
import { disk } from '../src/soubory/disk';
import { ted, web } from './databaze';
import { FakeEmail, FakeR2 } from './fakes';

// Místo pg_dump a pg_restore pracujeme s testovacím souborem.
vi.mock('node:child_process', () => ({
  execFile(prikaz: string, args: string[], ...zbytek: unknown[]) {
    const hotovo = zbytek.at(-1) as (e?: unknown) => void;
    if (prikaz === 'pg_dump') void writeFile(args.at(-1)!, 'TEST-dump').then(() => hotovo(), hotovo);
    else hotovo();
  },
}));

const adresare: string[] = [];
async function adresar() {
  const dir = await mkdtemp('TEST-zalohy-');
  adresare.push(dir);
  return dir;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of adresare.splice(0)) await rm(dir, { recursive: true, force: true });
});

it('hotová záloha ohlásí jen počet vadných příloh a po obnově zopakuje stejný seznam', async () => {
  const koren = await adresar(), zdroj = disk(koren), cil = await adresar();
  const uuid = crypto.randomUUID();
  await zdroj.put('totoznost/test', uuid);
  const otisk = '94ee059335e587e501cc4bf90613e0814f00a7b08bc7c648fd865a2af6a22cc2';
  const klice = [1, 2, 3, 4].map(i => 'prilohy/test/2026-12-16/' + uuid + '/' + i + '-' + otisk + '.pdf');
  const prilohy = klice.map(klic => ({ klic, otisk }));
  await zdroj.put(klice[1], 'TEST-špatný otisk');
  await writeFile(join(koren, klice[2]), 'TEST-vadné záhlaví');
  await zdroj.put(klice[3], 'TEST');
  const db = { connect: async () => ({
    on() {}, release() {},
    query: async (sql: string) => ({ rows: sql.includes('FROM prilohy') ? prilohy : [{ uuid, snimek: 'TEST' }] }),
  }) } as unknown as Pool;
  const hlaseni = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await zalohuj(db, zdroj, web.id, cil);
  const slozka = join(cil, web.id, uuid);
  const [den] = await readdir(slozka);
  expect(den).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(hlaseni.mock.calls).toEqual([['zaloha-neuplna', den, 3]]);
  expect(await readFile(join(slozka, den, 'chybi.txt'), 'utf8')).toBe(klice.slice(0, 3).join('\n') + '\n');
  expect(await readFile(join(slozka, den, 'databaze.dump'), 'utf8')).toBe('TEST-dump');
  const obnova = disk(join(slozka, den, 'soubory'));
  expect((await obnova.list({ prefix: 'prilohy/' })).objects.map(o => o.key)).toEqual([klice[3]]);
  const znovu = await adresar();
  await zalohuj(db, obnova, web.id, znovu);
  expect(await readFile(join(znovu, web.id, uuid, den, 'chybi.txt'), 'utf8')).toBe(klice.slice(0, 3).join('\n') + '\n');
});

it('cizí klíč ani selhání cílového disku se nesmí vydávat za chybějící přílohu', async () => {
  const zdroj = new FakeR2(), cil = new FakeR2();
  const klic = 'prilohy/test/1', otisk = '94ee059335e587e501cc4bf90613e0814f00a7b08bc7c648fd865a2af6a22cc2';
  await zdroj.put(klic, 'TEST');
  cil.putMode = 'error';
  await expect(zkopiruj(zdroj, cil, web.id, [{ klic, otisk }])).rejects.toThrow();
  await expect(zkopiruj(zdroj, cil, web.id, [{ klic: 'prilohy/jiny/1', otisk }])).rejects.toThrow('cizi-priloha');
});

const lhuta = 26 * 3_600_000;
function prostredi() {
  return { BUCKET: new FakeR2(), EMAIL: new FakeEmail(), ADMIN_TO: 'admin@example.com' };
}
it('bez zapnutí ani při prvním startu nic nehlásí, po 26 hodinách bez zálohy upozorní jednou denně', async () => {
  const data = await adresar(), dir = await adresar();
  const env = { ...prostredi(), BUCKET: disk(data) };
  await mkdir(join(dir, '.priprava-TEST'));
  await env.BUCKET.put('totoznost/test', 'TEST');
  const zacatek = new Date(ted - lhuta);
  await utimes(join(data, 'totoznost/test'), zacatek, zacatek);
  await hlidejZalohy(undefined, env, web, ted + 1);
  await hlidejZalohy(dir, env, web, ted);
  expect(env.EMAIL.sent).toHaveLength(0);
  await Promise.all([1, 2].map(() => hlidejZalohy(dir, env, web, ted + 1)));
  expect(env.EMAIL.sent.map(m => m.to)).toEqual([[env.ADMIN_TO]]);
  await hlidejZalohy(dir, env, web, ted + 86400000);
  expect(env.EMAIL.sent).toHaveLength(2);
});

it('kontrola rozliší čerstvou, starou a neúplnou zálohu, klíče do pošty nedá', async () => {
  const dir = await adresar(), uuid = crypto.randomUUID(), dnes = join(dir, web.id, uuid, '2026-12-16'), env = prostredi();
  await env.BUCKET.put('totoznost/test', uuid);
  await disk(join(dnes, 'soubory')).put('totoznost/test', uuid);
  await writeFile(join(dnes, 'databaze.dump'), 'TEST');
  await utimes(dnes, new Date(ted), new Date(ted));
  await hlidejZalohy(dir, env, web, ted + lhuta);
  expect(env.EMAIL.sent).toHaveLength(0);
  await hlidejZalohy(dir, env, web, ted + lhuta + 1);
  expect(env.EMAIL.sent).toHaveLength(1);
  await writeFile(join(dnes, 'chybi.txt'), 'TEST-soukromé');
  await utimes(dnes, new Date(ted), new Date(ted));
  await hlidejZalohy(dir, env, web, ted);
  expect(env.EMAIL.sent).toHaveLength(2);
  expect(env.EMAIL.sent[1].text).toContain('neúplná');
  expect(JSON.stringify(env.EMAIL.sent)).not.toContain('TEST-soukromé');
});

it('společný cíl oddělí weby a instalace a zachová starou zálohu', async () => {
  const dir = await adresar(), den = new Date().toISOString().slice(0, 10);
  await mkdir(join(dir, den));
  await writeFile(join(dir, den, 'databaze.dump'), 'TEST-puvodni');
  for (const id of ['test', 'druhy', 'test']) {
    const uuid = crypto.randomUUID(), zdroj = new FakeR2();
    await zdroj.put('totoznost/' + id, uuid);
    const db = { connect: async () => ({
      on() {}, release() {},
      query: async (sql: string) => ({ rows: sql.includes('FROM prilohy') ? [] : [{ uuid, snimek: 'TEST' }] }),
    }) } as unknown as Pool;
    await zalohuj(db, zdroj, id, dir);
    const cil = join(dir, id, uuid, den);
    expect(await readFile(join(cil, 'databaze.dump'), 'utf8')).toBe('TEST-dump');
    await zalohuj(db, zdroj, id, dir);
    await disk(join(cil, 'soubory')).put('totoznost/' + id, crypto.randomUUID());
    await expect(zalohuj(db, zdroj, id, dir)).rejects.toThrow('nesouhlasi-web');
  }
  expect(await readFile(join(dir, den, 'databaze.dump'), 'utf8')).toBe('TEST-puvodni');
});

it('hlídání odmítne čerstvou zálohu s cizím UUID i při správné cestě', async () => {
  const dir = await adresar(), env = prostredi(), uuid = crypto.randomUUID();
  await env.BUCKET.put('totoznost/test', uuid);
  for (const koren of [dir, join(dir, 'test', uuid)]) {
    const dnes = join(koren, '2026-12-16');
    await mkdir(dnes, { recursive: true });
    await writeFile(join(dnes, 'databaze.dump'), 'TEST');
    await disk(join(dnes, 'soubory')).put('totoznost/test', crypto.randomUUID());
    await utimes(dnes, new Date(ted), new Date(ted));
  }
  await hlidejZalohy(dir, env, web, ted);
  expect(env.EMAIL.sent).toHaveLength(1);
});
