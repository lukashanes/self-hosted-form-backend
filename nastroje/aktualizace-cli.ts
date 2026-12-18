import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { overAkce } from './ci';
import { createPublicKey, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pauza } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { aktualizuj, predej, schranka } from './aktualizator';
import { kodChyby, zaznam } from './chyby';
import { odemkni, terminal, vytvorKlice } from './klice';
import { nasad } from './nasad';
import { cloudflare } from './nasad-cloudflare';
import { linux } from './nasad-server';
import { podepis, registr, type Schvaleni } from './schvaleni';
import { balik, jeVerze, otisk, sestav } from './vydani';

async function testy() {
  const soubor = 'node_modules/.cache/' + randomUUID() + '.json';
  try {
    await promisify(execFile)(process.execPath, ['node_modules/vitest/vitest.mjs',
      'run', '--exclude', 'tests/weby/**', '--reporter=json', '--outputFile', soubor]);
    const r = JSON.parse(await cti(soubor));
    if (!r.success || !r.numPassedTests || r.numFailedTests) throw Error('testy');
    return 'Vitest bez soukromých webů, prošlo ' + r.numPassedTests + ', přeskočeno ' + r.numPendingTests;
  } finally { await rm(soubor, { force: true }); }
}

const vychozi = { vydani: 'dist', soukrome: '.aktualizace' };
const cti = (cesta: string) => readFile(cesta, 'utf8');
const uloz = (cesta: string, data: string) => writeFile(cesta, data, { flag: 'wx', mode: 0o600, flush: true });

export async function prikaz([akce, ...args]: string[], cesty = vychozi, vypis: (s: string) => void = console.log,
  env = process.env, vstup = terminal) {
  const cesta = (jmeno: string) => join(cesty.soukrome, jmeno);
  const denik = cesta('denik.sqlite');
  let web = '-', krok = 'argumenty';
  function priKroku(id: string, faze: string) {
    web = id;
    krok = faze;
  }
  const hlas = (id: string, faze: string) => vypis(id + ' – ' + faze);
  try {
    if (Object.hasOwn(env, 'BRANA_PODPIS')) throw Error('brana-podpis');
    const { values: v } = parseArgs({ args, options: {
      vydani: { type: 'string' }, zmeny: { type: 'string' }, cislo: { type: 'string' }, do: { type: 'string' },
      potvrdit: { type: 'string' }, klic: { type: 'string' }, bezpecnostni: { type: 'boolean' }, zapis: { type: 'boolean' },
    } });
    function povol(...nazvy: string[]) {
      if (Object.keys(v).some(k => !nazvy.includes(k))) throw Error('argumenty');
    }
    function hodnota(k: string) {
      if (!env[k]) throw Error('chybi-nastaveni');
      return env[k]!;
    }
    const verejny = async () => createPublicKey(await cti(akce === 'aktualizator' && env.BRANA_VEREJNY || cesta('verejny.pem')));
    if (akce === 'klice') {
      povol();
      krok = 'klice';
      await mkdir(cesty.soukrome, { recursive: true, mode: 0o700 });
      await vytvorKlice(cesty.soukrome, vstup);
      vypis('Pár klíčů Ed25519 vytvořen.');
      return 0;
    }
    if (akce === 'aktualizator') {
      povol('zapis');
      if (!v.zapis) throw Error('chybi-zapis');
      krok = 'schranka';
      web = hodnota('BRANA_WEB');
      if (!/^[a-z0-9-]{1,40}$/.test(web)) { web = '-'; throw Error('server'); }
      const url = hodnota('BRANA_SCHRANKA');
      const stav = await aktualizuj({ web, url, denik, hlas, priKroku, verejny: await verejny(), klic: hodnota('BRANA_POTVRZENI'),
        schranka: schranka(url, web, hodnota('BRANA_TOKEN')),
        cil: linux(hodnota('BRANA_DOMOV'), web, Number(env.PORT || 8080), hodnota('KONTROLA'), env.BRANA_COMPOSE === '1') });
      vypis(stav);
      return stav === 'zastaveno' ? 1 : 0;
    }
    krok = 'vydani';
    const verze = v.vydani;
    if (!verze || !jeVerze(verze)) throw Error('verze');
    const soubor = join(cesty.vydani, verze + '.json');
    if (akce === 'vydani') {
      povol('vydani', 'zmeny');
      if (!v.zmeny) throw Error('zmeny');
      // Vlastní brány vydáváme i před zveřejněním. Zástupné hodnoty blokují jen veřejnou kopii.
      if (existsSync('.github')) overAkce('.github');
      const data = await sestav(verze, v.zmeny, await testy());
      await mkdir(cesty.vydani, { recursive: true });
      await uloz(soubor, data);
      vypis(soubor + ' SHA-256 ' + otisk(data));
      return 0;
    }
    if (akce !== 'nasad') throw Error('prikaz');
    const seznam = cesta('brany.json');
    const cislo = Number(v.cislo);
    const schvaleni = cesta(cislo + '.json');
    if (v.zapis) {
      krok = 'schvaleni';
      povol('vydani', 'cislo', 'zapis');
      if (!Number.isSafeInteger(cislo) || cislo < 1) throw Error('cislo');
      const s: Schvaleni = JSON.parse(await cti(schvaleni));
      if (s.plan.cislo !== cislo || s.plan.verze !== verze) throw Error('jiny-plan');
      const stav = await nasad({ denik, seznam, data: () => cti(soubor), schvaleni: s, verejny: await verejny(),
        poZapisu: hlas, priKroku,
        cil: b => cloudflare(b, hodnota('PRISTUP_' + b.klic), hodnota('KONTROLA_' + b.klic)),
        server: (b, jenCti, data) => predej(schranka(b.url, b.web, hodnota('PRISTUP_' + b.klic)),
          b, hodnota('POTVRZENI_' + b.klic), s, data, jenCti),
      });
      vypis(stav);
      return stav === 'zastaveno' ? 1 : 0;
    }
    povol('vydani', 'cislo', 'do', 'bezpecnostni', 'potvrdit', 'klic');
    const data = await cti(soubor), hash = otisk(data);
    const { manifest } = balik(data, { verze, otisk: hash });
    krok = 'registr';
    const brany = registr(JSON.parse(await cti(seznam)));
    krok = 'nahled';
    if (v.klic && !v.potvrdit) throw Error('chybi-potvrzeni');
    vypis((v.potvrdit ? 'Potvrzení' : 'Suchý běh') + ' – ' + verze + ' SHA-256 ' + hash);
    vypis('Změny – ' + manifest.zmeny);
    vypis('Testy – ' + manifest.testy);
    vypis(v.bezpecnostni ? 'Bezpečnostní oprava bez čekání na pilotní bráně.' : 'Po pilotní bráně den provozu.');
    for (const b of brany) vypis([b.poradi, b.skupina, b.web, b.druh, b.verze, '→', verze,
      b.automatika ? (b.verze === verze ? 'již nasazeno' : 'automaticky') : 'ručně, přeskočit',
      b.druh === 'server' ? 'schránka ' + b.url + '/' + b.web :
        b.url + ' účet ' + b.ucet + ' Worker ' + b.worker + ' D1 ' + b.d1,
      'sada klíčů', b.klic].join(' '));
    vypis('Návrat – předchozí Worker včetně vazeb a proměnných nebo předchozí adresář serveru. Databáze zůstane, bod obnovy před migrací.');
    if (!v.cislo && !v.do && !v.potvrdit) return 0;
    const konec = Date.parse(v.do ?? '');
    if (!Number.isSafeInteger(cislo) || cislo <= 0 || !Number.isFinite(konec) || konec <= Date.now()) throw Error('platnost');
    const navrh = { verze, otisk: hash, brany, cislo, do: konec, bezpecnostni: !!v.bezpecnostni };
    const kod = otisk(JSON.stringify(navrh));
    vypis('Číslo ' + cislo + ', platí do ' + new Date(konec).toISOString());
    if (!v.potvrdit) { vypis('Pro potvrzení přidejte --potvrdit ' + kod); return 0; }
    if (kod !== v.potvrdit) throw Error('zmeneny-nahled');
    krok = 'podpis';
    const klic = await odemkni(v.klic ?? cesta('soukromy.pem'), vstup);
    const s = podepis({ ...navrh, od: Date.now() }, klic);
    await uloz(schvaleni, JSON.stringify(s));
    vypis('Schválení uloženo pro číslo ' + cislo + '.');
    return 0;
  } catch (e) {
    const kod = krok === 'argumenty' && kodChyby(e) === 'neznama' ? 'argumenty' : kodChyby(e);
    vypis(web + ' – ' + krok + ' ' + kod);
    if (!zaznam(denik, { web, krok, kod })) vypis('denik-nedostupny');
    return 2;
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const opakuj = process.argv[2] === 'aktualizator' && process.env.BRANA_COMPOSE === '1';
  do {
    process.exitCode = await prikaz(process.argv.slice(2));
    if (opakuj) await pauza(60_000);
  } while (opakuj);
}
