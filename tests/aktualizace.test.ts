import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { join } from 'node:path';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { balik, sestav, otisk } from '../nastroje/vydani';
import { registr, podepis, over, type Brana, type Plan } from '../nastroje/schvaleni';
import { nasad, type Cil, type Cas } from '../nastroje/nasad';
import { aktualizuj, predej, type Schranka } from '../nastroje/aktualizator';
import { cloudflare } from '../nastroje/nasad-cloudflare';
import { prikaz } from '../nastroje/aktualizace-cli';
import { pripravServer } from '../nastroje/nasad-server';

const klice = generateKeyPairSync('ed25519');
const od = Date.parse('2026-12-16T08:00:00Z'), den = 86_400_000;
const verze = '4.1.0', puvodni = '4.0.0-a';
const brany: Brana[] = (['test', 'pilot', 'vlastni', 'klient'] as const).map((skupina, i) => ({
  web: 'test-' + i, druh: 'cloudflare', skupina, verze: puvodni, poradi: i + 1, automatika: true,
  klic: 'TEST_' + i, url: 'https://test-' + i + '.example.com', ucet: 'a'.repeat(32),
  worker: 'test-' + i, d1: '00000000-0000-4000-8000-00000000000' + i,
}));
let data: string, plan: Plan;
beforeAll(async () => {
  data = await sestav(verze, 'TEST-změna', 'TEST-prošlo');
  plan = { verze, otisk: otisk(data), brany, od, do: od + 3 * den, cislo: 7, bezpecnostni: false };
});
const podpis = (p = plan) => podepis(p, klice.privateKey);

it('balík je opakovatelný, se serverem, Workerem a oběma schématy', async () => {
  expect(await sestav(verze, 'TEST-změna', 'TEST-prošlo')).toBe(data);
  const b = balik(data, plan);
  expect(Object.keys(b.soubory)).toEqual(expect.arrayContaining(['server.mjs', 'worker.mjs',
    'migrations-web/0001_podani.sql', 'migrations-postgres/0001_podani.sql']));
  for (const [cesta, obsah] of Object.entries(b.soubory)) expect(b.manifest.otisky[cesta]).toBe(otisk(obsah));
  expect(() => balik(data + ' ', plan)).toThrow();
  const jiny = data.replace('TEST-změna', 'TEST-jiná');
  expect(() => balik(jiny, plan)).toThrow();
  b.soubory['server.mjs'] += ' ';
  const vadny = JSON.stringify(b);
  expect(() => balik(vadny, { ...plan, otisk: otisk(vadny) })).toThrow();
});

it('schéma nepřijme tajemství, duplicity, přeskakování etap ani vypnutý pilot', () => {
  expect(registr(brany)).toEqual(brany);
  for (const zmena of [{ token: 'TEST' }, { web: 'test-0' }, { poradi: 1 }, { skupina: 'klient' },
    { automatika: false }, { klic: 'TEST-obsah' }, { url: 'https://test:TEST@example.com' }])
    expect(() => registr([brany[0], { ...brany[1], ...zmena }, ...brany.slice(2)])).toThrow();
});

it('vzor projde schématem a vypnutá automatika se nedotkne ani serveru', async () => {
  const seznam = registr(JSON.parse(await readFile('nastroje/brany.example.json', 'utf8')));
  const t = await mistni();
  seznam[2].automatika = false;
  const s = podpis({ ...plan, brany: seznam, bezpecnostni: true });
  expect(await nasad({ ...t.volby, brany: seznam, schvaleni: s })).toBe('hotovo');
  expect(t.verzeWebu).toEqual([verze, verze, puvodni, puvodni]);
});

it('podpis váže seznam, otisk, naléhavost i platnost', () => {
  const s = podpis();
  expect(over(s, klice.publicKey, od)).toEqual(plan);
  for (const ted of [od - 1, plan.do]) expect(() => over(s, klice.publicKey, ted)).toThrow();
  expect(() => over(s, generateKeyPairSync('ed25519').publicKey, od)).toThrow();
  for (const pole of [{ brany: brany.slice(0, 3) }, { otisk: 'a'.repeat(64) }, { bezpecnostni: true }, { cislo: 8 }])
    expect(() => over({ ...s, plan: { ...plan, ...pole } }, klice.publicKey, od)).toThrow();
});

let dir: string;
afterEach(async () => {
  vi.unstubAllGlobals();
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function mistni() {
  dir = await mkdtemp('TEST-');
  let ted = od;
  const cas: Cas = { ted: () => ted, cekej: async ms => { ted += ms; } };
  const udalosti: string[] = [], verzeWebu = brany.map(b => b.verze);
  const chyby = { web: -1, stare: 0 };
  const cil = (b: Brana): Cil => {
    const i = b.poradi - 1;
    return {
      async stav() { return verzeWebu[i]; },
      async bod() { udalosti.push('bod' + i); return 'TEST-bod'; },
      async migruj() { udalosti.push('sql' + i); },
      async nahraj() { return verze; },
      async prepni(id) { udalosti.push(id + '/' + i); verzeWebu[i] = id; },
      async kontrola() {
        if (verzeWebu[i] === verze && chyby.stare-- > 0) return { verze: puvodni, stari: 0 };
        return { verze: verzeWebu[i], stari: i === chyby.web && verzeWebu[i] === verze ? 2 * den : 0 };
      },
    };
  };
  const volby = { denik: join(dir, 'denik.sqlite'), cas, cil, verejny: klice.publicKey, brany, data, schvaleni: podpis() };
  return { volby, chyby, udalosti, verzeWebu, posun: (ms: number) => { ted += ms; } };
}

it('čeká na ustálení verze, potom na den provozu a nepřepne dvakrát', async () => {
  const t = await mistni();
  t.chyby.stare = 4;
  expect(await nasad(t.volby)).toBe('ceka');
  expect(t.verzeWebu).toEqual([verze, verze, puvodni, puvodni]);
  t.posun(den);
  expect(await nasad(t.volby)).toBe('hotovo');
  expect(await nasad(t.volby)).toBe('hotovo');
  expect(t.udalosti).toEqual(brany.flatMap((_, i) => ['bod' + i, 'sql' + i, verze + '/' + i]));
  await expect(nasad({ ...t.volby, schvaleni: podpis({ ...plan, cislo: 6 }) })).rejects.toThrow();
  await expect(nasad({ ...t.volby, schvaleni: podpis({ ...plan, bezpecnostni: true }) })).rejects.toThrow();
});

it('chyba druhé vrátí jen druhou, zastavení platí i po restartu', async () => {
  const t = await mistni();
  t.chyby.web = 1;
  for (let i = 0; i < 2; i++) expect(await nasad(t.volby)).toBe('zastaveno');
  expect(t.verzeWebu).toEqual([verze, puvodni, puvodni, puvodni]);
  expect(t.udalosti.at(-1)).toBe(puvodni + '/1');
  expect(t.udalosti).not.toContain('bod2');
});

it('po vypršení jde jen vrátit rozpracovaného pilota, další plán se nezablokuje', async () => {
  const t = await mistni();
  expect(await nasad(t.volby)).toBe('ceka');
  t.posun(4 * den);
  expect(await nasad(t.volby)).toBe('zastaveno');
  expect(t.verzeWebu).toEqual([verze, puvodni, puvodni, puvodni]);
  const seznam = brany.map((b, i) => i ? b : { ...b, verze });
  const s = podpis({ ...plan, brany: seznam, cislo: 8, do: od + 6 * den });
  expect(await nasad({ ...t.volby, brany: seznam, schvaleni: s })).toBe('ceka');
});

it('přerušené vrácení pilota dokončí i po zotavení kontroly', async () => {
  const t = await mistni();
  await nasad(t.volby);
  t.posun(den);
  t.chyby.web = 1;
  await expect(nasad({ ...t.volby, cil: b => ({ ...t.volby.cil(b), async prepni() { throw Error('TEST-pád'); } }) }))
    .rejects.toThrow('TEST-pád');
  t.chyby.web = -1;
  expect(await nasad(t.volby)).toBe('zastaveno');
  expect(t.verzeWebu).toEqual([verze, puvodni, puvodni, puvodni]);
});

it('pouhá shoda verze v registru nedokazuje ověřený otisk ani den provozu', async () => {
  const t = await mistni();
  const seznam = brany.map((b, i) => i < 2 ? { ...b, verze } : b);
  t.verzeWebu[0] = t.verzeWebu[1] = verze;
  expect(await nasad({ ...t.volby, brany: seznam, schvaleni: podpis({ ...plan, brany: seznam }) })).toBe('zastaveno');
  expect(t.udalosti).toEqual([]);
});

it('záměna plánu a balíku zastaví běh před první změnou', async () => {
  const t = await mistni();
  await expect(nasad({ ...t.volby, brany: brany.slice(0, 3) })).rejects.toThrow();
  await expect(nasad({ ...t.volby, data: data + ' ' })).rejects.toThrow();
  expect(t.udalosti).toEqual([]);
});

it('suchý běh bez klíče a zápisu, potvrzení váže přesně zobrazený plán', async () => {
  dir = await mkdtemp('TEST-');
  const cesty = { soukrome: dir, vydani: dir };
  await writeFile(join(dir, verze + '.json'), data);
  const seznam = brany.map((b, i) => ({ ...b, automatika: i !== 3 }));
  await writeFile(join(dir, 'brany.json'), JSON.stringify(seznam));
  const pred = await readdir(dir);
  const args = ['nasad', '--vydani', verze, '--cislo', '7', '--do', new Date(Date.now() + 3 * den).toISOString()];
  const zpravy: string[] = [];
  const heslo = 'TEST-soukrome-heslo';
  const spust = (a: string[], env = {}, vstup = async () => {
    expect(zpravy.at(-1)).toContain('platí do');
    expect(zpravy.slice(-6).join(' ')).toContain('Návrat');
    return heslo;
  }) => prikaz(a, cesty, s => zpravy.push(s), env, vstup);
  expect(await prikaz(args.slice(0, 3), cesty, s => zpravy.push(s), {})).toBe(0);
  expect(zpravy[0]).toBe('Suchý běh – ' + verze + ' SHA-256 ' + otisk(data));
  for (const co of ['Suchý běh', 'TEST-změna', 'TEST-prošlo', 'test-0', puvodni, verze, 'ručně', 'Návrat'])
    expect(zpravy.join(' ')).toContain(co);
  expect(await readdir(dir)).toEqual(pred);
  expect(await spust(args)).toBe(0);
  const kod = zpravy.at(-1)!.split(' ').at(-1)!;
  expect(await spust([...args, '--potvrdit', kod, '--bezpecnostni'])).toBe(2);
  const potvrdit = [...args, '--potvrdit', kod];
  const cesta = join(dir, 'soukromy.pem');
  await writeFile(cesta, klice.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  expect(await spust(potvrdit)).toBe(2);
  expect(zpravy.at(-1)).toContain('nesifrovany-klic');
  await writeFile(cesta, klice.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: heslo }));
  expect(await spust(potvrdit, { BRANA_PODPIS: 'TEST' })).toBe(2);
  expect(await spust([...potvrdit, '--heslo', heslo])).toBe(2);
  expect(await spust(potvrdit, {}, async () => 'TEST-spatne')).toBe(2);
  const cli = join(dir, 'cli.mjs');
  await build({ entryPoints: ['nastroje/aktualizace-cli.ts'], bundle: true, platform: 'node', format: 'esm',
    packages: 'external', outfile: cli });
  const roura = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { prikaz } from './${cli.replaceAll('\\', '/')}';
    process.exitCode = await prikaz(${JSON.stringify(potvrdit)}, ${JSON.stringify(cesty)}, console.log, {});`],
    { input: heslo + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
  expect(roura.status).toBe(2);
  expect(roura.stdout).toContain('terminal');
  expect(roura.stdout + roura.stderr).not.toContain(heslo);
  expect(await spust(potvrdit)).toBe(0);
  const soubor = await readFile(join(dir, '7.json'), 'utf8');
  expect(over(JSON.parse(soubor), klice.publicKey, Date.now()).brany).toEqual(seznam);
  expect(soubor + zpravy.join('')).not.toContain('PRIVATE KEY');
  expect(soubor + zpravy.join('')).not.toContain(heslo);
  expect(await spust([...args, '--zapis'])).toBe(2);
});

it('vytvoření klíčů vyžaduje dvě shodná dlouhá hesla a nic nepřepíše', async () => {
  dir = await mkdtemp('TEST-');
  const vytvor = (...hesla: string[]) => prikaz(['klice'], { soukrome: dir, vydani: dir }, () => {}, {}, async () => hesla.shift()!);
  const heslo = 'TEST-1234567';
  expect(await vytvor('TEST-kratke', 'TEST-kratke')).toBe(2);
  expect(await vytvor(heslo, heslo + 'x')).toBe(2);
  const verejny = join(dir, 'verejny.pem'), soukromy = join(dir, 'soukromy.pem');
  await writeFile(verejny, 'TEST-existuje');
  expect(await vytvor(heslo, heslo)).toBe(2);
  expect(await readFile(verejny, 'utf8')).toBe('TEST-existuje');
  await rm(verejny);
  expect(await vytvor(heslo, heslo)).toBe(0);
  const key = await readFile(soukromy, 'utf8');
  expect(key.startsWith('-----BEGIN ENCRYPTED ' + 'PRIVATE KEY-----')).toBe(true);
  const k = createPrivateKey({ key, passphrase: heslo });
  expect(k.asymmetricKeyType).toBe('ed25519');
  expect(createPublicKey(k).equals(createPublicKey(await readFile(verejny)))).toBe(true);
  await rm(verejny);
  expect(await vytvor(heslo, heslo)).toBe(2);
  expect(await readFile(soukromy, 'utf8')).toBe(key);
});

function postup(denik: string) {
  const db = new DatabaseSync(denik, { readOnly: true });
  try { return JSON.parse(String(db.prepare('SELECT postup FROM beh WHERE cislo=7').get()!.postup)); }
  finally { db.close(); }
}

it.each([true, false])('stará fronta, bezpečnostní režim %s, srovnání po pádu', async bezpecnostni => {
  const t = await mistni(), zpravy: string[] = [];
  const v = { ...t.volby, schvaleni: podpis({ ...plan, bezpecnostni }),
    cil: (b: Brana) => ({ ...t.volby.cil(b), async kontrola() {
      return { verze: t.verzeWebu[b.poradi - 1], stari: den + t.volby.cas.ted() - od };
    } }) };
  const spust = () => nasad({ ...v, poZapisu(web, faze) {
    zpravy.push(web + ' ' + faze);
    if (web === 'test-0' && faze === 'kontrola') throw Error('TEST-pád');
  } });
  if (bezpecnostni) {
    await expect(spust()).rejects.toThrow('TEST-pád');
    t.posun(60000);
    expect(await nasad(v)).toBe('hotovo');
  } else {
    expect(await spust()).toBe('zastaveno');
    expect(t.udalosti).toEqual([]);
  }
  expect(zpravy.join(' ')).toMatch(/test-0 .*front/i);
});

it('i bezpečnostní oprava vrací zhoršenou starou frontu a ověří návrat', async () => {
  const t = await mistni();
  const stav = await nasad({ ...t.volby, schvaleni: podpis({ ...plan, bezpecnostni: true }),
    cil: b => ({ ...t.volby.cil(b), async kontrola() {
      return { verze: t.verzeWebu[0], stari: den + (t.verzeWebu[0] === verze ? 60000 : 0) };
    } }) });
  expect(stav).toBe('zastaveno');
  expect(t.udalosti.at(-1)).toBe(puvodni + '/0');
  expect(postup(t.volby.denik).chyba).toMatchObject({ kod: 'fronta', web: 'test-0', krok: 'kontrola' });
});

it.each(['hotovo', 'zastaveno'])('registr po %s se dopíše po pádu právě jednou', async stav => {
  const t = await mistni(), seznam = brany.map((b, i) => ({ ...b, automatika: i !== 3 }));
  const cesta = join(dir, 'brany.json'), pred = JSON.stringify(seznam);
  await writeFile(cesta, pred);
  if (stav === 'zastaveno') t.chyby.web = 1;
  const v = { ...t.volby, brany: seznam, seznam: cesta, schvaleni: podpis({ ...plan, brany: seznam, bezpecnostni: true }) };
  const zaloha = join(dir, 'brany.7.json');
  await writeFile(zaloha, 'TEST-cizi');
  await expect(nasad(v)).rejects.toThrow();
  expect(postup(v.denik).stav).toBe(stav);
  expect(await readFile(cesta, 'utf8')).toBe(pred);
  await expect(nasad({ ...v, schvaleni: podpis({ ...v.schvaleni.plan, cislo: 8 }) })).rejects.toThrow('rozpracovany-beh');
  await rm(zaloha);
  const cizi = JSON.stringify(seznam.map((b, i) => i ? b : { ...b, klic: 'TEST_CIZI' }));
  await writeFile(cesta, cizi);
  await expect(nasad(v)).rejects.toThrow('jiny-seznam');
  expect(await readFile(cesta, 'utf8')).toBe(cizi);
  await writeFile(cesta, pred);
  t.posun(5 * den);
  const bezCile = { ...v, cil() { throw Error('TEST-opakovani'); } };
  expect(await nasad(bezCile)).toBe(stav);
  const nove = JSON.parse(await readFile(cesta, 'utf8'));
  expect(nove.map((b: Brana) => b.verze)).toEqual(t.verzeWebu);
  expect(await readFile(zaloha, 'utf8')).toBe(pred);
  const cas = (await stat(cesta)).mtimeMs;
  expect(await nasad({ ...bezCile, brany: nove })).toBe(stav);
  expect((await stat(cesta)).mtimeMs).toBe(cas);
  expect(await readFile(zaloha, 'utf8')).toBe(pred);
  await writeFile(join(dir, '7.json'), JSON.stringify(v.schvaleni));
  await writeFile(join(dir, 'verejny.pem'), klice.publicKey.export({ type: 'spki', format: 'pem' }));
  const vypis: string[] = [];
  expect(await prikaz(['nasad', '--vydani', verze, '--cislo', '7', '--zapis'], { vydani: dir, soukrome: dir },
    s => vypis.push(s), {})).toBe(stav === 'hotovo' ? 0 : 1);
  expect(vypis.at(-1)).toBe(stav);
  expect((await stat(cesta)).mtimeMs).toBe(cas);
});

it('CLI u chyby před první kontrolou uvede krok a bránu i v deníku', async () => {
  dir = await mkdtemp('TEST-');
  const ted = Date.now(), s = podpis({ ...plan, od: ted - 1000, do: ted + den });
  await writeFile(join(dir, '7.json'), JSON.stringify(s));
  await writeFile(join(dir, 'brany.json'), JSON.stringify(brany));
  await writeFile(join(dir, verze + '.json'), data);
  await writeFile(join(dir, 'verejny.pem'), klice.publicKey.export({ type: 'spki', format: 'pem' }));
  const vypis: string[] = [];
  expect(await prikaz(['nasad', '--vydani', verze, '--cislo', '7', '--zapis'], { vydani: dir, soukrome: dir },
    s => vypis.push(s), {})).toBe(2);
  expect(vypis.at(-1)).toBe('test-0 – pred chybi-nastaveni');
  const db = new DatabaseSync(join(dir, 'denik.sqlite'), { readOnly: true });
  try {
    expect(db.prepare('SELECT web, krok, kod FROM chyby').get()).toEqual({ web: 'test-0', krok: 'pred', kod: 'chybi-nastaveni' });
  } finally { db.close(); }
});

it('neznámá chyba zůstane bez cizích dat v deníku i v hlášení', async () => {
  const t = await mistni(), zpravy: string[] = [];
  expect(await nasad({ ...t.volby, poZapisu: (web, krok) => zpravy.push(web + ' ' + krok),
    cil: b => ({ ...t.volby.cil(b), async bod() { throw Error('TEST-tajne /tmp/TEST https://example.com/?TEST Authorization'); } }),
  })).toBe('zastaveno');
  const p = postup(t.volby.denik);
  expect(p.chyba).toEqual({ web: 'test-0', krok: 'zaloha', kod: 'neznama' });
  expect(zpravy.join(' ')).toContain('test-0 zaloha neznama');
  expect(JSON.stringify(p) + zpravy.join(' ')).not.toMatch(/TEST-tajne|Authorization|example.com|tmp/);
});

it('verze na disku obsahuje pouze server a jeho ověřené migrace', async () => {
  dir = await mkdtemp('TEST-');
  const b = balik(data, plan), cesta = await pripravServer(dir, b);
  expect((await readdir(cesta)).sort()).toEqual(['migrations-postgres', 'server.mjs']);
  expect(await readFile(join(cesta, 'server.mjs'), 'utf8')).toBe(b.soubory['server.mjs']);
  expect(await readFile(join(cesta, 'migrations-postgres/0002_stari.sql'), 'utf8')).toContain('CREATE INDEX');
});

it('po pádu za přepnutím pokračuje kontrolou, bezpečnostní oprava nečeká den', async () => {
  const t = await mistni();
  const volby = { ...t.volby, schvaleni: podpis({ ...plan, bezpecnostni: true }) };
  let spadni = true;
  await expect(nasad({ ...volby, poZapisu() {
    if (spadni && t.verzeWebu[1] === verze) { spadni = false; throw Error('TEST-pád'); }
  } })).rejects.toThrow('TEST-pád');
  expect(await nasad(volby)).toBe('hotovo');
  expect(t.udalosti.filter(x => x === verze + '/1')).toHaveLength(1);
  expect(t.verzeWebu).toEqual(brany.map(() => verze));
});

it('ztrátu zápisu deníku po výměně řeší zjištěním aktivního ID', async () => {
  const t = await mistni();
  await expect(nasad({ ...t.volby, poZapisu(web, faze) {
    if (web === 'test-0' && faze === 'prepnout') {
      t.verzeWebu[0] = verze;
      throw Error('TEST-pád');
    }
  } })).rejects.toThrow('TEST-pád');
  expect(await nasad(t.volby)).toBe('ceka');
  expect(t.udalosti).not.toContain(verze + '/0');
  expect(t.udalosti.filter(x => x === 'bod0')).toHaveLength(1);
});

const server: Brana = { web: 'test-3', verze: puvodni, druh: 'server', poradi: 4, skupina: 'klient',
  automatika: true, url: 'https://test.example.com', klic: 'TEST_3' };
async function seServerem() {
  const t = await mistni(), soubory = new Map<string, string>();
  const schranka: Schranka = {
    async cti(k) { return soubory.get(k); },
    async uloz(k, v) { soubory.set(k, v); },
  };
  const seznam = [...brany.slice(0, 3), server], klic = 'TEST-' + crypto.randomUUID();
  const s = podpis({ ...plan, brany: seznam, bezpecnostni: true });
  const volby = { ...t.volby, brany: seznam, schvaleni: s,
    server: (b: Brana, jenCti: boolean) => predej(schranka, b, klic, s, data, jenCti) };
  const misto = { schranka, web: server.web, url: server.url, klic, verejny: klice.publicKey,
    denik: join(dir, 'server'), cas: t.volby.cas, cil: t.volby.cil(server) };
  return { ...t, volby, s, misto, soubory };
}

it('server stahuje až na řadě, nedostane cizí údaje a opakování jen obnoví potvrzení', async () => {
  const t = await seServerem();
  expect(await aktualizuj(t.misto)).toBe('ceka');
  expect(await nasad(t.volby)).toBe('ceka');
  expect(t.soubory.get('schvaleni')).not.toContain('test-0');
  expect(t.verzeWebu[3]).toBe(puvodni);
  expect(await aktualizuj(t.misto)).toBe('hotovo');
  expect(await aktualizuj(t.misto)).toBe('hotovo');
  expect(await nasad(t.volby)).toBe('hotovo');
  expect(t.udalosti.filter(x => x === 'bod3')).toHaveLength(1);
  t.posun(4 * den);
  expect(await aktualizuj(t.misto)).toBe('hotovo');
  expect(JSON.parse(t.soubory.get('vysledek-7')!).stav).toBe('hotovo');
  t.posun(-4 * den);
  await predej(t.misto.schranka, server, t.misto.klic, podpis({ ...t.s.plan, cislo: 6 }), data);
  await expect(aktualizuj(t.misto)).rejects.toThrow();
});

it('server před bodem obnovy odmítne cizí podpis, jiný web, poškozený balík i prošlé schválení', async () => {
  const t = await seServerem();
  await nasad(t.volby);
  await expect(aktualizuj({ ...t.misto, verejny: generateKeyPairSync('ed25519').publicKey })).rejects.toThrow();
  await expect(aktualizuj({ ...t.misto, web: 'test-cizi' })).rejects.toThrow();
  t.soubory.set(plan.otisk, data + ' ');
  await expect(aktualizuj(t.misto)).rejects.toThrow();
  t.soubory.set(plan.otisk, data);
  t.posun(4 * den);
  await expect(aktualizuj(t.misto)).rejects.toThrow();
  expect(t.udalosti).not.toContain('bod3');
  expect(await nasad(t.volby)).toBe('zastaveno');
});

it('podvržený výsledek nepustí dál a přerušený návrat serveru nepotřebuje nový balík', async () => {
  const t = await seServerem();
  await nasad(t.volby);
  t.soubory.set('vysledek-7', JSON.stringify({ stav: 'hotovo', mac: 'a'.repeat(64) }));
  await expect(nasad(t.volby)).rejects.toThrow();
  t.chyby.web = 3;
  const cil = t.misto.cil;
  await expect(aktualizuj({ ...t.misto, cil: { ...cil, async prepni(id) {
    if (id === puvodni) throw Error('TEST-pád');
    await cil.prepni(id);
  } } })).rejects.toThrow('TEST-pád');
  t.soubory.delete(plan.otisk);
  t.posun(4 * den);
  expect(await aktualizuj(t.misto)).toBe('zastaveno');
  expect(t.verzeWebu[3]).toBe(puvodni);
  expect(await nasad(t.volby)).toBe('zastaveno');
});

it('server po chybě vrací původní verzi, výsledek zastaví řídící běh', async () => {
  const t = await seServerem();
  t.chyby.web = 3;
  await nasad(t.volby);
  expect(await aktualizuj(t.misto)).toBe('zastaveno');
  expect(t.verzeWebu[3]).toBe(puvodni);
  expect(await nasad(t.volby)).toBe('zastaveno');
});

it.each(['ECONNREFUSED', 'proces-skoncil'])('server při %s nečeká na všech 16 kontrol', async kod => {
  const t = await seServerem();
  await nasad(t.volby);
  const cil = t.misto.cil;
  let pokusy = 0;
  expect(await aktualizuj({ ...t.misto, cil: { ...cil, async kontrola() {
    if (t.verzeWebu[3] === verze) {
      pokusy++;
      throw Object.assign(Error(kod), { cause: { code: kod } });
    }
    return cil.kontrola();
  } } })).toBe('zastaveno');
  expect(pokusy).toBeLessThanOrEqual(3);
  expect(t.verzeWebu[3]).toBe(puvodni);
});

it('neúspěšná zkouška zastaví výměnu a předá podepsanou příčinu', async () => {
  const t = await seServerem();
  await nasad(t.volby);
  expect(await aktualizuj({ ...t.misto, cil: { ...t.misto.cil, async vyzkousej() { throw Error('zkouska-serveru'); } } }))
    .toBe('zastaveno');
  expect(t.udalosti).not.toContain(verze + '/3');
  const chyba = { web: 'test-3', krok: 'zkouska', kod: 'zkouska-serveru' };
  expect(postup(t.misto.denik).chyba).toEqual(chyba);
  const zprava = t.soubory.get('vysledek-7')!;
  t.soubory.set('vysledek-7', zprava.replace('zkouska-serveru', 'fronta'));
  await expect(nasad(t.volby)).rejects.toThrow('potvrzeni-serveru');
  t.soubory.set('vysledek-7', zprava);
  expect(await nasad(t.volby)).toBe('zastaveno');
  expect(postup(t.volby.denik).chyba).toEqual(chyba);
});

it('cizí přepnutí během zkoušky nepřepíše ani nevrátí', async () => {
  const t = await seServerem();
  await nasad(t.volby);
  await expect(aktualizuj({ ...t.misto, cil: { ...t.misto.cil, async vyzkousej() { t.verzeWebu[3] = 'TEST-cizi'; } } }))
    .rejects.toThrow('cizi-zmena');
  expect(t.verzeWebu[3]).toBe('TEST-cizi');
  expect(t.udalosti).not.toContain(verze + '/3');
});

it('vyšší číslo nepředběhne server čekající na kontrolu', async () => {
  const t = await seServerem();
  await nasad(t.volby);
  await expect(nasad({ ...t.volby, schvaleni: podpis({ ...t.s.plan, cislo: 8 }) })).rejects.toThrow();
});

it('pilot na serveru vydá potvrzení až po dni a nové kontrole', async () => {
  const t = await seServerem();
  const pilot: Brana = { ...server, skupina: 'pilot', poradi: 2 };
  const s = podpis({ ...plan, brany: [brany[0], pilot] });
  await predej(t.misto.schranka, pilot, t.misto.klic, s, data);
  expect(await aktualizuj(t.misto)).toBe('ceka');
  expect(t.soubory.has('vysledek-7')).toBe(false);
  t.posun(den);
  t.chyby.web = 3;
  expect(await aktualizuj(t.misto)).toBe('zastaveno');
  expect(t.verzeWebu[3]).toBe(puvodni);
});

it('Cloudflare přebírá vazby, nejdřív uloží záložku a vrací ID celé verze', async () => {
  const b = brany[0];
  if (b.druh !== 'cloudflare') throw Error();
  const cesty: string[] = [];
  const cil = cloudflare(b, 'TEST', 'TEST', async (cesta, telo) => {
    cesty.push(cesta);
    if (cesta.endsWith('/deployments') && !telo) return { deployments: [{ versions: [{ version_id: 'TEST-1', percentage: 100 }] }] };
    if (cesta.endsWith('/versions/TEST-1')) return { resources: { bindings: [
      { name: 'DB_TEST_0', id: b.d1 }, { name: 'WEB_JSON' }, { name: 'KONTROLA' }],
      script_runtime: { compatibility_date: '2026-01-01' } } };
    if (cesta.endsWith('/bookmark')) return { bookmark: 'TEST-bod' };
    if (cesta.endsWith('/query')) return [{ success: true, results: [{ web: b.web }] }];
    if (telo instanceof FormData) {
      expect(String(telo.get('metadata'))).toContain('"type":"inherit"');
      expect(await (telo.get('worker.mjs') as File).text()).toBe(balik(data, plan).soubory['worker.mjs']);
      return { id: 'TEST-2' };
    }
    expect(telo).toEqual({ strategy: 'percentage', versions: [{ version_id: 'TEST-1', percentage: 100 }] });
    return {};
  });
  const puvodniId = await cil.stav();
  expect(await cil.bod()).toBe('TEST-bod');
  await cil.migruj(balik(data, plan));
  expect(await cil.nahraj(balik(data, plan))).toBe('TEST-2');
  await cil.prepni(puvodniId);
  expect(cesty.findIndex(x => x.endsWith('/bookmark'))).toBeLessThan(cesty.findIndex(x => x.endsWith('/query')));
});

const stara = { version_id: 'TEST-1', percentage: 100 }, nova = { version_id: 'TEST-2', percentage: 100 };
const zkouska = [stara, { ...nova, percentage: 0 }];

it('Cloudflare pozná rozpracovanou zkoušku v obou pořadích a odmítne cizí rozdělení', async () => {
  let versions = zkouska;
  const cil = cloudflare(brany[0], 'TEST', 'TEST', async () => ({ deployments: [{ versions }] }));
  expect(await cil.stav()).toBe('TEST-1');
  versions = [...zkouska].reverse();
  expect(await cil.stav()).toBe('TEST-1');
  for (versions of [[{ ...stara, percentage: 90 }, { ...nova, percentage: 10 }], [stara, nova],
    [stara, { ...stara, percentage: 0 }], [...zkouska, { version_id: 'TEST-3', percentage: 0 }]]) {
    await expect(cil.stav()).rejects.toThrow('probiha-nasazeni');
  }
});

async function worker(zkus: (string | number)[] = [], po: (string | number)[] = []) {
  const t = await mistni(), klic = 'TEST-' + crypto.randomUUID();
  const api = { versions: [stara], zapis: [] as object[], prerusUklid: false, ztratOdpoved: false, vypadek: false };
  const pokusy: Request[] = [], kontroly: Request[] = [], casy: number[] = [];
  vi.stubGlobal('fetch', async (req: Request) => {
    const zkousi = api.versions.length === 2;
    const prepnuto = !zkousi && api.versions[0].version_id === nova.version_id;
    if (zkousi) { pokusy.push(req); casy.push(t.volby.cas.ted()); }
    if (prepnuto) kontroly.push(req);
    const stav = zkousi ? zkus.shift() ?? verze : prepnuto ? po.shift() ?? verze : puvodni;
    if (typeof stav === 'number') return new Response('TEST-tajne', { status: stav });
    return Response.json({ verze: stav, stari: 0, nonce: req.headers.get('X-Nonce') });
  });
  const volby = { ...t.volby, cil(b: Brana) {
    const cil = t.volby.cil(b);
    if (b.poradi !== 1) return cil;
    const cf = cloudflare(b, 'TEST', klic, async (cesta, telo) => {
      if (cesta !== '/workers/scripts/test-0/deployments') throw Error('TEST-cesta');
      if (api.vypadek) throw Error('TEST-pád');
      if (!telo) return { deployments: [{ versions: api.versions }] };
      const { versions } = telo as { versions: typeof api.versions };
      if (api.prerusUklid && versions.length === 1 && versions[0].version_id === stara.version_id) throw Error('TEST-pád');
      api.zapis.push(telo);
      api.versions = versions;
      if (api.ztratOdpoved && versions.length === 2) throw Error('TEST-ztráta');
      return {};
    }, t.volby.cas);
    return { ...cil, stav: cf.stav, prepni: cf.prepni, kontrola: cf.kontrola, vyzkousej: cf.vyzkousej,
      async nahraj() { return nova.version_id; } };
  } };
  return { ...t, volby, api, pokusy, kontroly, casy, klic };
}

it('Worker dostane provoz až po třech podepsaných kontrolách nové verze v řadě', async () => {
  const t = await worker([puvodni, verze, verze, puvodni, 500, 502, 429, 503, verze, verze, verze]);
  expect(await nasad(t.volby)).toBe('ceka');
  expect(t.api.zapis).toEqual([{ strategy: 'percentage', versions: zkouska }, { strategy: 'percentage', versions: [nova] }]);
  expect(t.pokusy).toHaveLength(11);
  expect(t.casy.map(c => c - t.casy[0])).toEqual(Array.from({ length: 11 }, (_, i) => i * 3000));
  expect(new Set(t.pokusy.map(r => r.headers.get('X-Nonce'))).size).toBe(11);
  for (const r of t.pokusy) {
    expect(r.url).toBe('https://test-0.example.com/kontrola/test-0');
    expect(r.headers.get('Cloudflare-Workers-Version-Overrides')).toBe('test-0="TEST-2"');
    const text = ['GET', '/kontrola/test-0', r.headers.get('X-Cas'), r.headers.get('X-Nonce')].join('\n');
    expect(r.headers.get('X-Podpis')).toBe(createHmac('sha256', t.klic).update(text).digest('hex'));
  }
  expect(t.kontroly).toHaveLength(3);
  for (const r of t.kontroly) expect(r.headers.has('Cloudflare-Workers-Version-Overrides')).toBe(false);
});

it.each([[500, 3], [puvodni, 16], [429, 16]] as const)('zkouška při %s uklidí kandidáta bez přepnutí', async (stav, pocet) => {
  const t = await worker(Array(17).fill(stav));
  expect(await nasad(t.volby)).toBe('zastaveno');
  expect(t.pokusy).toHaveLength(pocet);
  expect(t.api.zapis).toEqual([{ strategy: 'percentage', versions: zkouska }, { strategy: 'percentage', versions: [stara] }]);
  expect(postup(t.volby.denik).chyba).toEqual({ web: 'test-0', krok: 'zkouska', kod: 'zkouska-workeru' });
});

it.each([true, false])('po pádu uprostřed zkoušky nezůstane verze s 0 % (vypršelo %s)', async vyprselo => {
  const t = await worker();
  const cas = t.volby.cas, cekej = cas.cekej;
  cas.cekej = async ms => {
    if (t.pokusy.length === 2) {
      t.api.vypadek = true;
      throw Error('TEST-pád');
    }
    await cekej(ms);
  };
  await expect(nasad(t.volby)).rejects.toThrow('TEST-pád');
  expect(t.api.versions).toEqual(zkouska);
  cas.cekej = cekej;
  t.api.vypadek = false;
  t.api.versions.reverse();
  if (vyprselo) t.posun(4 * den);
  expect(await nasad(t.volby)).toBe(vyprselo ? 'zastaveno' : 'ceka');
  expect(t.api.versions).toEqual([vyprselo ? stara : nova]);
  expect(t.pokusy).toHaveLength(vyprselo ? 2 : 5);
  expect(t.udalosti.filter(x => x === 'sql0')).toHaveLength(1);
});

it('ztracená odpověď na založení zkoušky nenechá kandidáta v nasazení', async () => {
  const t = await worker();
  t.api.ztratOdpoved = true;
  expect(await nasad(t.volby)).toBe('zastaveno');
  expect(t.api.versions).toEqual([stara]);
  expect(postup(t.volby.denik).chyba.kod).toBe('zkouska-workeru');
});

it('vypršení během úspěšné zkoušky nechá jen původní verzi', async () => {
  const t = await worker();
  t.posun(3 * den - 9000);
  expect(await nasad(t.volby)).toBe('zastaveno');
  expect(t.pokusy).toHaveLength(3);
  expect(t.api.versions).toEqual([stara]);
  expect(t.kontroly).toHaveLength(0);
});

it('pád při úklidu zkoušky neuzavře deník se zbylou verzí na 0 %', async () => {
  const t = await worker(Array(16).fill(500));
  t.api.prerusUklid = true;
  await expect(nasad(t.volby)).rejects.toThrow('TEST-pád');
  expect(t.api.versions).toEqual(zkouska);
  t.api.prerusUklid = false;
  expect(await nasad(t.volby)).toBe('zastaveno');
  expect(t.api.versions).toEqual([stara]);
});

it('po přepnutí přeruší 429 i jiná verze řadu 5xx a kontrola pokračuje', async () => {
  const t = await worker([], [500, 502, 429, 503, 500, puvodni, 500]);
  expect(await nasad(t.volby)).toBe('ceka');
  expect(t.kontroly).toHaveLength(10);
  expect(t.api.versions).toEqual([nova]);
});

it('i kontrola již nasazené verze zachová příčinu chyby', async () => {
  const po: number[] = [], t = await worker([], po);
  expect(await nasad(t.volby)).toBe('ceka');
  t.posun(den);
  expect(await nasad(t.volby)).toBe('hotovo');
  po.push(...Array(16).fill(429));
  const seznam = brany.map(b => ({ ...b, verze }));
  const schvaleni = podpis({ ...plan, brany: seznam, cislo: 8 });
  const zpravy: string[] = [];
  expect(await nasad({ ...t.volby, brany: seznam, schvaleni, poZapisu: (_, krok) => zpravy.push(krok) })).toBe('zastaveno');
  expect(zpravy.at(-1)).toBe('pred kontrola-429');
});

it.each([[503, 3, 'kontrola-5xx'], [429, 16, 'kontrola-429'], [puvodni, 16, 'kontrola-verze'],
  [403, 16, 'kontrola']] as const)('po přepnutí chyba %s vrátí původní verzi a uloží jen kód', async (stav, pocet, kod) => {
  const t = await worker([], Array(17).fill(stav)), zpravy: string[] = [];
  expect(await nasad({ ...t.volby, poZapisu: (_, krok) => zpravy.push(krok) })).toBe('zastaveno');
  expect(t.kontroly).toHaveLength(pocet);
  expect(t.api.versions).toEqual([stara]);
  const p = postup(t.volby.denik);
  expect(p.chyba).toEqual({ web: 'test-0', krok: 'kontrola', kod });
  expect(JSON.stringify(p) + zpravy.join(' ')).not.toMatch(/example.com|TEST-tajne/);
});

it.each([false, true])('prošlé nedoručené schválení uzavře i se starým pokynem (%s) a zachová pořadí', async starsi => {
  const t = await seServerem();
  if (starsi) await predej(t.misto.schranka, server, t.misto.klic, podpis({ ...t.s.plan, cislo: 6 }), data);
  const uloz = t.misto.schranka.uloz;
  t.misto.schranka.uloz = async (k, v) => {
    if (k === 'schvaleni') throw Error('TEST-pád');
    await uloz(k, v);
  };
  await expect(nasad(t.volby)).rejects.toThrow('TEST-pád');
  const pred = [...t.soubory];
  t.posun(4 * den);
  expect(await nasad(t.volby)).toBe('zastaveno');
  expect([...t.soubory]).toEqual(pred);
  expect(postup(t.volby.denik).server).toBeUndefined();
  const seznam = brany.slice(0, 3).map(b => ({ ...b, verze }));
  const dalsi = (cislo: number) => nasad({ ...t.volby, brany: seznam,
    schvaleni: podpis({ ...plan, brany: seznam, cislo, do: od + 6 * den }) });
  await expect(dalsi(6)).rejects.toThrow('poradi-nebo-rozpracovany-beh');
  expect(await dalsi(8)).toBe('hotovo');
});

it.each([false, true])('doručený pokyn po expiraci dál čeká na podepsaný výsledek (ztráta odpovědi %s)', async ztrata => {
  const t = await seServerem();
  if (ztrata) {
    const uloz = t.misto.schranka.uloz;
    t.misto.schranka.uloz = async (k, v) => {
      await uloz(k, v);
      if (k === 'schvaleni') throw Error('TEST-pád');
    };
    await expect(nasad(t.volby)).rejects.toThrow('TEST-pád');
  } else expect(await nasad(t.volby)).toBe('ceka');
  t.posun(4 * den);
  expect(await nasad(t.volby)).toBe('ceka');
  t.soubory.delete('schvaleni');
  expect(await nasad(t.volby)).toBe('ceka');
  await expect(nasad({ ...t.volby, schvaleni: podpis({ ...t.s.plan, cislo: 8, do: od + 6 * den }) }))
    .rejects.toThrow('poradi-nebo-rozpracovany-beh');
});

it('náhled ukáže adresy, účet, Worker, D1 a názvy sad bez tajemství', async () => {
  dir = await mkdtemp('TEST-');
  await writeFile(join(dir, verze + '.json'), data);
  const b = { ...brany[0], worker: 'jiny-worker' };
  if (b.druh !== 'cloudflare') throw Error();
  await writeFile(join(dir, 'brany.json'), JSON.stringify([b, brany[1], server]));
  const log: string[] = [];
  expect(await prikaz(['nasad', '--vydani', verze], { soukrome: dir, vydani: dir }, s => log.push(s),
    { PRISTUP_TEST_0: 'TEST-tajne', POTVRZENI_TEST_3: 'TEST-heslo' })).toBe(0);
  for (const udaj of [b.url, b.ucet, b.worker, b.d1, b.klic, server.url + '/' + server.web, server.klic])
    expect(log.join(' ')).toContain(udaj);
  expect(log.join(' ')).not.toMatch(/TEST-tajne|TEST-heslo/);
});

it('návrat prošlého plánu nesmaže cizí zkoušku na 0 %', async () => {
  const t = await worker();
  await expect(nasad({ ...t.volby, poZapisu(_, krok) {
    if (krok === 'prepnout') throw Error('TEST-pád');
  } })).rejects.toThrow('TEST-pád');
  t.api.versions = [{ version_id: 'TEST-cizi', percentage: 0 }, stara];
  t.posun(4 * den);
  await expect(nasad(t.volby)).rejects.toThrow('cizi-zmena');
  expect(t.api.zapis).toEqual([]);
  expect(postup(t.volby.denik).krok.faze).toBe('vratit');
});

it('konec pilotu zastaví fronta vzniklá minutu po přepnutí', async () => {
  const t = await mistni();
  expect(await nasad(t.volby)).toBe('ceka');
  t.posun(den);
  expect(await nasad({ ...t.volby, cil: b => ({ ...t.volby.cil(b), async kontrola() {
    return { verze: t.verzeWebu[b.poradi - 1], stari: b.skupina === 'pilot' ? den - 60_000 : 0 };
  } }) })).toBe('zastaveno');
  expect(postup(t.volby.denik).chyba.kod).toBe('fronta');
  expect(t.verzeWebu).toEqual([verze, puvodni, puvodni, puvodni]);
});

it('kontroly nové verze počkají na dokončení práce starého serveru', async () => {
  const t = await seServerem();
  await nasad(t.volby);
  const cil = t.misto.cil, cas = t.misto.cas;
  let start = 0, predcasne = 0;
  const pomaly = { ...cil, async prepni(id: string) {
    await cil.prepni(id);
    start = cas.ted() + 15_000;
  }, async spusten(id: string) { return id === await cil.stav() && cas.ted() >= start; },
  async kontrola() {
    if (cas.ted() < start) {
      predcasne++;
      throw Object.assign(Error(), { code: 'ECONNREFUSED' });
    }
    return cil.kontrola();
  } };
  expect(await aktualizuj({ ...t.misto, cil: pomaly })).toBe('hotovo');
  expect(predcasne).toBe(0);
  expect(t.verzeWebu[3]).toBe(verze);
});

it('nečitelná schránka ani neplatný starší pokyn neuzavřou přerušené předání', async () => {
  const t = await seServerem();
  await expect(nasad({ ...t.volby, priKroku(_, krok) {
    if (krok === 'schranka') throw Error('TEST-pád');
  } })).rejects.toThrow('TEST-pád');
  t.posun(4 * den);
  const cti = t.misto.schranka.cti;
  t.misto.schranka.cti = async k => {
    if (k === 'schvaleni') throw Error('TEST-cteni');
    return cti(k);
  };
  await expect(nasad(t.volby)).rejects.toThrow('TEST-cteni');
  t.misto.schranka.cti = cti;
  t.soubory.set('schvaleni', JSON.stringify({ plan: { cislo: 6 } }));
  await expect(nasad(t.volby)).rejects.toThrow();
  expect(postup(t.volby.denik).server).toBe(true);
});

it('i dříve nasazený pilot po dni zastaví stará fronta', async () => {
  const t = await mistni();
  expect(await nasad({ ...t.volby, schvaleni: podpis({ ...plan, bezpecnostni: true }) })).toBe('hotovo');
  const seznam = brany.map(b => ({ ...b, verze }));
  const v = { ...t.volby, brany: seznam, schvaleni: podpis({ ...plan, brany: seznam, cislo: 8 }) };
  expect(await nasad(v)).toBe('ceka');
  t.posun(den);
  t.chyby.web = 1;
  expect(await nasad(v)).toBe('zastaveno');
});
