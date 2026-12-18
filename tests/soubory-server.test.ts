import { VYCHOZI_LIMITY } from '../src/jadro/limity';
import { zkopiruj } from '../nastroje/zalohuj';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { disk } from '../src/soubory/disk';
import { s3 } from '../src/soubory/s3';
import { nouzovaKopie, obnovKopie, pocetKopii } from '../src/soubory/nouzova';
import { ulozPrilohy } from '../src/soubory/r2';
import { vyber } from '../src/jadro/prilohy';
import { ted, vstup, web } from './databaze';

async function naDisku(proved: (d: ReturnType<typeof disk>, cesta: string) => Promise<void>) {
  const cesta = await mkdtemp('TEST-disk-');
  try { await proved(disk(cesta), cesta); }
  finally { await rm(cesta, { recursive: true, force: true }); }
}

it('disk publikuje celé bajty a metadata jen jednomu vítězi a odmítá starý ETag', () => naDisku(async (d, cesta) => {
  const k = 'test/1', volne = { onlyIf: { etagDoesNotMatch: '*' } };
  const r = await Promise.all([d, disk(cesta)].map(s => s.put(k, 'TEST-č', { ...volne, customMetadata: { test: 'ě' } })));
  expect(r.filter(Boolean)).toHaveLength(1);
  const a = await d.get(k);
  expect(a?.customMetadata?.test).toBe('ě');
  expect(new TextDecoder().decode(await a!.arrayBuffer())).toBe('TEST-č');
  const zmena = { onlyIf: { etagMatches: a!.etag } };
  expect((await Promise.all([d.put(k, 'a', zmena), d.put(k, 'b', zmena)])).filter(Boolean)).toHaveLength(1);
  await d.put('test/2', 'TEST');
  const strana = await d.list({ prefix: 'test/', limit: 1 });
  expect(strana.truncated).toBe(true);
  await d.delete(k);
  expect((await d.list({ prefix: 'test/', cursor: strana.cursor })).objects.map(x => x.key)).toEqual(['test/2']);
  expect(await readdir(cesta + '/test')).toHaveLength(1);
}));

it('opuštěný zámek rezervace ani kurzoru nezastaví zápis a vyhraje jediný proces', () => naDisku(async (d, cesta) => {
  const klic = 'nouzove/test/mista/2026-12-16/neovereno/0';
  await mkdir(join(cesta, klic + '.lock'), { recursive: true });
  const zapis = async () => (await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { disk } from './src/soubory/disk.ts';
    const r = await disk(process.argv[1]).put(process.argv[2], 'TEST', { onlyIf: { etagDoesNotMatch: '*' } });
    console.log(!!r);
  `, cesta, klic])).stdout.trim();
  expect((await Promise.all([zapis(), zapis()])).sort()).toEqual(['false', 'true']);
  await mkdir(join(cesta, 'nouzove/test/kurzor.lock'));
  expect(await d.put('nouzove/test/kurzor', 'TEST')).toBeTruthy();
}));

it('živý zámek vydrží čekání a po násilném ukončení ho systém uvolní', () => naDisku(async (d, cesta) => {
  const puvodni = await d.put('test/1', 'TEST-původní');
  const drzi = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    console.log('TEST');
    setInterval(() => db.exec('SELECT 1'), 1000);
  `, join(cesta, '.zamek.sqlite')]);
  const konec = once(drzi, 'exit');
  try {
    await once(drzi.stdout, 'data');
    const zapisy = Promise.all([d, disk(cesta)].map(s =>
      s.put('test/1', 'TEST-nový', { onlyIf: { etagMatches: puvodni!.etag } })));
    await new Promise(r => setTimeout(r, 100));
    expect((await d.head('test/1'))?.etag).toBe(puvodni!.etag);
    drzi.kill('SIGKILL');
    expect((await zapisy).filter(Boolean)).toHaveLength(1);
  } finally { drzi.kill('SIGKILL'); await konec; }
}));

it('úklid po dni smaže jen dočasný soubor s vlastním ETag a nenechá se zmást cizím UUID', () => naDisku(async (d, cesta) => {
  const dir = join(cesta, 'nouzove/test/ceka');
  const docasny = async (klic: string) => {
    const o = await d.put('nouzove/test/ceka/' + klic, 'TEST-text');
    const jmeno = '.' + o!.etag;
    await rename(join(dir, klic), join(dir, jmeno));
    return jmeno;
  };
  const stary = await docasny('1'), novy = await docasny('2'), cizi = '.' + crypto.randomUUID();
  await writeFile(join(dir, cizi), 'TEST-cizí');
  await writeFile(join(dir, '.TEST'), 'TEST');
  for (const jmeno of [stary, cizi, '.TEST']) await utimes(join(dir, jmeno), new Date(ted - 86400000), new Date(ted - 86400000));
  await utimes(join(dir, novy), new Date(ted), new Date(ted));
  await d.uklidDocasne(ted);
  expect((await readdir(dir)).sort()).toEqual([novy, cizi, '.TEST'].sort());
}));

it('disk odmítne cesty ven, název návštěvníka zůstane jen v záznamu', () => naDisku(async d => {
  for (const k of ['../test', '/test', 'test/../x', 'C:\\test', 'a//b', 'test\\x', 'a/.', 'test:tok'])
    await expect(d.put(k, 'TEST')).rejects.toThrow();
  const v = vstup('overeno', ted, true);
  const { prijate, odmitnute } = await vyber(v.form, v.soubory, 'overeno', 0);
  const p = await ulozPrilohy(d, v.podani, '2026-12-16', prijate, odmitnute, crypto.randomUUID() + '/');
  const k = p.prilohy![0].klic;
  expect(k).not.toContain('TEST-soubor');
  expect(new TextDecoder().decode(await (await d.get(k))!.arrayBuffer())).toBe('%PDF-TEST');
}));

it('nouzová kopie na disku přežije nový adaptér a obnoví se bez souborů', () => naDisku(async (d, cesta) => {
  const v = vstup('overeno', ted, true);
  const r = await Promise.all([d, disk(cesta)].map(async s => nouzovaKopie(s, v, VYCHOZI_LIMITY, await v.otisk())));
  expect(r.map(x => x.druh).sort()).toEqual(['duplicita', 'nove']);
  const zpet = disk(cesta);
  expect(await pocetKopii(zpet, web.id, 'ceka')).toBe(1);
  let obnoveno = 0;
  await obnovKopie(zpet, web, ted, async () => {}, async p => {
    expect(p.soubory).toEqual([]);
    expect(p.podani.stav).toBe('neovereno');
    obnoveno++;
    return { druh: 'duplicita', odmitnute: [] };
  });
  expect(obnoveno).toBe(1);
  expect(await pocetKopii(zpet, web.id, 'ceka')).toBe(0);
}));

const s = { endpoint: 'https://s3.example.com', bucket: 'test', region: 'eu-test-1', access: 'TEST-id', secret: 'TEST-heslo' };
it('S3 podepisuje i podmínky, zakáže přesměrování a odliší obsazené místo od výpadku', async () => {
  let kod = 412;
  const d = s3(s, async (url, init) => {
    expect(String(url)).toBe('https://s3.example.com/test/test/1');
    expect(init?.redirect).toBe('error');
    const h = new Headers(init?.headers);
    expect(h.get('if-none-match')).toBe('*');
    expect(h.get('authorization')).toBe('AWS4-HMAC-SHA256 Credential=TEST-id/20261216/eu-test-1/s3/aws4_request, SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date, Signature=5224887d345b97a0fdeebd342bce28c473df6d64d34e017c7aef54add374201d');
    return new Response('', { status: kod });
  }, () => ted);
  const pridej = () => d.put('test/1', 'TEST', { onlyIf: { etagDoesNotMatch: '*' } });
  expect(await pridej()).toBeNull();
  kod = 500;
  await expect(pridej()).rejects.toThrow('s3-500');
  expect(() => s3({ ...s, endpoint: 'http://example.com' })).toThrow();
});

it('S3 stránkuje s metadaty z HEAD, chyba XML nesmí vypadat jako prázdná složka', async () => {
  const d = s3(s, async (url, init) => {
    if (init?.method === 'HEAD') return new Response(null, { headers: {
      etag: '"TEST-etag"', 'content-length': '4', 'last-modified': new Date(ted).toUTCString(),
      'x-amz-meta-brana': Buffer.from('{"id":"TEST-1"}').toString('base64url'),
    } });
    if (String(url).includes('continuation-token=TEST%2B%2F%3D')) return new Response('<Error/>');
    return new Response('<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>test/1</Key></Contents><NextContinuationToken>TEST+/=</NextContinuationToken></ListBucketResult>');
  });
  const a = await d.list({ prefix: 'test/', include: ['customMetadata'] });
  expect(a.objects[0]).toMatchObject({ key: 'test/1', etag: 'TEST-etag', size: 4, customMetadata: { id: 'TEST-1' } });
  await expect(d.list({ prefix: 'test/', cursor: a.cursor })).rejects.toThrow();
});

it('záloha ověří otisk přílohy a zachová i rezervaci čekající kopie', () => naDisku(async d => naDisku(async cil => {
  const v = vstup();
  await nouzovaKopie(d, v, VYCHOZI_LIMITY, await v.otisk());
  await d.put('prilohy/test/1', 'TEST');
  const kopie = (otisk: string) => zkopiruj(d, cil, web.id, [{ klic: 'prilohy/test/1', otisk }]);
  await expect(kopie('TEST-chybny')).resolves.toEqual(['prilohy/test/1']);
  expect(await cil.head('prilohy/test/1')).toBeNull();
  await expect(kopie('94ee059335e587e501cc4bf90613e0814f00a7b08bc7c648fd865a2af6a22cc2')).resolves.toEqual([]);
  expect(await pocetKopii(cil, web.id, 'ceka')).toBe(1);
  await obnovKopie(cil, web, ted, async () => {}, async () => ({ druh: 'duplicita', odmitnute: [] }));
  const mista = await cil.list({ prefix: 'nouzove/test/mista/' });
  expect(mista.objects[0].size).toBe(0);
  expect(await pocetKopii(cil, web.id, 'ceka')).toBe(0);
})));

it('neúspěšný podmíněný zápis nepřevezme ani nesmaže cizí soubor', () => naDisku(async d => {
  const v = vstup('overeno', ted, true);
  const { prijate } = await vyber(v.form, v.soubory, 'overeno', 0);
  const uloz = () => ulozPrilohy(d, v.podani, '2026-12-16', prijate, [], 'TEST-pokus/');
  const prvni = await uloz();
  const druhy = await uloz();
  expect(druhy.prilohy).toBeUndefined();
  expect(druhy.odmitnute?.[0].duvod).toBe('uloziste');
  expect(await d.head(prvni.prilohy![0].klic)).not.toBeNull();
}));
