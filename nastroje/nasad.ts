import { createHmac, randomUUID, type KeyObject } from 'node:crypto';
import { link, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pauza } from 'node:timers/promises';
import { kodChyby, type Chyba } from './chyby';
import { overPokyn, podepsanyPlan, registr, type Brana, type Plan, type Schvaleni, type Pokyn } from './schvaleni';
import { balik, otisk, type Balik } from './vydani';

export interface Cas { ted(): number; cekej(ms: number): Promise<void> }
export const hodiny: Cas = { ted: Date.now, cekej: pauza };
export interface Cil {
  stav(): Promise<string>;
  bod(): Promise<string>;
  migruj(b: Balik): Promise<void>;
  nahraj(b: Balik): Promise<string>;
  vyzkousej?(id: string, verze: string): Promise<void>;
  prepni(id: string, zmena?: { puvodni: string; nova: string }): Promise<void>;
  spusten?(id: string): Promise<boolean>;
  kontrola(): Promise<{ verze: string; stari: number }>;
}

export function dotaz(url: string, web: string, klic: string) {
  const cesta = '/kontrola/' + web, cas = String(Date.now()), nonce = randomUUID();
  const mac = createHmac('sha256', klic).update(['GET', cesta, cas, nonce].join('\n')).digest('hex');
  return new Request(url + cesta, { headers: { 'X-Cas': cas, 'X-Nonce': nonce, 'X-Podpis': mac, 'Cache-Control': 'no-store' },
    redirect: 'error', signal: AbortSignal.timeout(8000) });
}

export async function zkontroluj(url: string, web: string, klic: string, verzeWorkeru?: string) {
  const req = dotaz(url, web, klic);
  if (verzeWorkeru) req.headers.set('Cloudflare-Workers-Version-Overrides', verzeWorkeru);
  const r = await fetch(req);
  if (r.status >= 500 && r.status < 600) throw Error('kontrola-5xx');
  if (r.status === 429) throw Error('kontrola-429');
  if (!r.ok) throw Error('kontrola');
  const v = await r.json() as { verze: string; stari: number; nonce: string };
  if (v.nonce !== req.headers.get('X-Nonce')) throw Error('stara-odpoved');
  return v;
}

// Spouštěč může ještě čekat na dokončení pošty staré verze.
async function pockejNaStart(cil: Cil, id: string, cas: Cas) {
  if (!cil.spusten) return;
  const doKdy = cas.ted() + 6 * 60_000;
  while (!await cil.spusten(id)) {
    if (cas.ted() >= doKdy) throw Error('casovy-limit');
    await cas.cekej(500);
  }
}

const hodina = 3_600_000;
interface Fronta { stari: number; cas: number }
export async function bezi(cil: Pick<Cil, 'kontrola'>, verze: string, cas: Cas, pred?: Fronta,
  rychle?: Brana['druh']): Promise<Fronta | string> {
  let poSobe = 0, odmitnuto = 0, chyby5xx = 0, kod = 'kontrola';
  for (let i = 0; i < 16; i++) {
    if (i) await cas.cekej(3000);
    const zacatek = cas.ted();
    try {
      const r = await cil.kontrola();
      odmitnuto = chyby5xx = 0;
      if (r.verze !== verze) kod = 'kontrola-verze';
      else if (!Number.isSafeInteger(r.stari) || r.stari < 0) kod = 'kontrola';
      // Měření na bráně proběhlo mezi odesláním dotazu a přijetím odpovědi.
      else if (pred && r.stari > pred.stari + Math.max(0, cas.ted() - pred.cas)) kod = 'fronta';
      else {
        if (++poSobe === 3) return { stari: r.stari, cas: zacatek };
        continue;
      }
    } catch (e) {
      kod = kodChyby(e);
      if (kod !== 'kontrola-5xx') chyby5xx = 0;
      else if (rychle && ++chyby5xx === 3) return kod;
      if (kod !== 'spojeni-odmitnuto') odmitnuto = 0;
      if (rychle === 'server' && (kod === 'proces-skoncil' || (kod === 'spojeni-odmitnuto' && ++odmitnuto >= 3))) return kod;
    }
    poSobe = 0;
  }
  return kod;
}

export type Vysledek = 'hotovo' | 'ceka' | 'zastaveno';
export class ProsleSchvaleni extends Error {
  readonly vysledek: Vysledek;
  constructor(stav: Vysledek) {
    super('prosle-schvaleni');
    this.vysledek = stav === 'hotovo' ? 'hotovo' : 'zastaveno';
  }
}
interface Krok { pred?: Fronta; puvodni: string; bod?: string; nova?: string; faze: 'priprava' | 'prepnout' | 'kontrola' | 'vratit' }
interface Postup {
  cislo: number; id: string; i: number; stav: Vysledek; krok?: Krok; pilotDo?: number;
  server?: boolean; predano?: boolean; chyba?: Chyba; zapsatSeznam?: boolean;
  historie: { web: string; cil: string; otisk: string; cas: number; ok: boolean; krok?: Krok }[];
}
type Hlas = (web: string, krok: string) => void;
interface Beh { p: Postup; uloz(): void; hlas?: Hlas; priKroku?: Hlas }

// Zámek držíme přes vzdálená volání. Jednotlivé zápisy deníku jsou samostatně trvalé.
export async function sDenikem(cesta: string, s: Schvaleni | Pokyn, cas: Cas, proved: (beh: Beh) => Promise<Vysledek>,
  konec: (beh: Beh) => Promise<void>) {
  const zamek = new DatabaseSync(cesta + '.zamek');
  try {
    zamek.exec('BEGIN IMMEDIATE');
    const db = new DatabaseSync(cesta);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS beh (cislo INTEGER PRIMARY KEY, postup TEXT NOT NULL)');
      const r = db.prepare('SELECT postup FROM beh ORDER BY cislo DESC LIMIT 1').get();
      const minuly: Postup | undefined = r && JSON.parse(String(r.postup));
      const cislo = s.plan.cislo, id = otisk(JSON.stringify(s.plan));
      if (minuly && (cislo < minuly.cislo || (cislo === minuly.cislo && id !== minuly.id) ||
        (cislo > minuly.cislo && (minuly.krok || minuly.server || minuly.zapsatSeznam)))) throw Error('poradi-nebo-rozpracovany-beh');
      const p: Postup = minuly?.cislo === cislo ? minuly :
        { cislo, id, i: 0, stav: 'ceka', historie: minuly?.historie.filter(r => r.ok) ?? [] };
      const uloz = () => { db.prepare('INSERT OR REPLACE INTO beh VALUES (?, ?)').run(cislo, JSON.stringify(p)); };
      if (p.stav !== 'ceka') {
        await konec({ p, uloz });
        return p.stav;
      }
      // Po vypršení dovolíme jen návrat rozpracovaného kroku nebo převzetí výsledku.
      if (cas.ted() < s.plan.od) throw Error('platnost');
      if (cas.ted() >= s.plan.do && !p.krok && !p.server) throw new ProsleSchvaleni(p.stav);
      const stav = await proved({ p, uloz });
      if (stav !== 'ceka') await konec({ p, uloz });
      return stav;
    } finally { db.close(); }
  } finally { zamek.close(); }
}

export async function jedna(cil: Cil, brana: Brana, b: Balik | undefined, plan: Omit<Plan, 'brany'>,
  cas: Cas, { p, uloz, hlas, priKroku }: Beh): Promise<boolean | 'ceka'> {
  const platne = () => cas.ted() >= plan.od && cas.ted() < plan.do;
  const chyba = (krok: string, kod: string) => {
    p.chyba = { web: brana.web, krok, kod };
    return false;
  };
  if (!p.krok) {
    priKroku?.(brana.web, 'pred');
    if (!platne()) return chyba('pred', 'platnost');
    const pred = await bezi(cil, brana.verze, cas);
    if (typeof pred === 'string') return chyba('pred', pred);
    if (pred.stari > hodina) {
      hlas?.(brana.web, 'fronta starší než hodina');
      if (!plan.bezpecnostni) return chyba('pred', 'fronta');
    }
    const puvodni = await cil.stav();
    if (!puvodni) throw Error('puvodni-verze');
    p.krok = { puvodni, pred, faze: 'priprava' };
    uloz();
  }
  const k = p.krok;
  if (!platne() && k.faze !== 'priprava' && k.faze !== 'vratit') {
    chyba(k.faze, 'platnost');
    k.faze = 'vratit';
    uloz();
  }
  if (k.faze === 'priprava') {
    let krok = 'zaloha';
    try {
      if (!platne() || !b) throw Error('platnost');
      k.bod ??= await cil.bod();
      if (!k.bod) throw Error('zaloha');
      uloz();
      if (!platne()) throw Error('platnost');
      krok = 'migrace';
      await cil.migruj(b);
      if (!platne()) throw Error('platnost');
      krok = 'nahrani';
      k.nova = await cil.nahraj(b);
      if (!k.nova || k.nova === k.puvodni) throw Error('nova-verze');
    } catch (e) { return chyba(krok, kodChyby(e)); }
    k.faze = 'prepnout';
    uloz();
  }
  if (k.faze === 'prepnout') {
    priKroku?.(brana.web, 'prepnout');
    const nyni = await cil.stav();
    if (nyni !== k.puvodni && nyni !== k.nova) throw Error('cizi-zmena');
    if (nyni !== k.nova && cil.vyzkousej) {
      try { await cil.vyzkousej(k.nova!, plan.verze); }
      catch (e) {
        const kod = kodChyby(e);
        // Při nedokončeném úklidu musí jít navázat na rozpracovaný krok.
        if (brana.druh === 'cloudflare' && kod !== 'zkouska-workeru') throw e;
        return chyba('zkouska', kod);
      }
      if (await cil.stav() !== k.puvodni) throw Error('cizi-zmena');
    }
    if (!platne()) {
      chyba('prepnout', 'platnost');
      if (nyni === k.puvodni && brana.druh === 'server') return false;
      k.faze = 'vratit';
    } else {
      try {
        if (nyni !== k.nova) await cil.prepni(k.nova!, { puvodni: k.puvodni, nova: k.nova! });
        k.faze = 'kontrola';
      } catch (e) { chyba('prepnout', kodChyby(e)); k.faze = 'vratit'; }
    }
    uloz();
  }
  if (k.faze === 'kontrola') {
    priKroku?.(brana.web, 'kontrola');
    if (p.pilotDo && cas.ted() < p.pilotDo) return 'ceka';
    await pockejNaStart(cil, k.nova!, cas);
    const stav = await bezi(cil, plan.verze, cas, k.pred, brana.druh);
    if (typeof stav === 'string') chyba('kontrola', stav);
    else if (p.pilotDo && stav.stari > hodina) chyba('kontrola', 'fronta');
    else if (!platne()) chyba('kontrola', 'platnost');
    else if (await cil.stav() !== k.nova) chyba('kontrola', 'cizi-zmena');
    else {
      if (brana.skupina !== 'pilot' || plan.bezpecnostni || p.pilotDo) return true;
      p.pilotDo = cas.ted() + 86_400_000;
      uloz();
      return 'ceka';
    }
    k.faze = 'vratit';
    uloz();
  }
  // Pád při návratu nesmí dovolit další pokus o nasazení.
  priKroku?.(brana.web, 'vratit');
  const nyni = await cil.stav();
  if (nyni !== k.nova && nyni !== k.puvodni) throw Error('cizi-zmena');
  // Po ztracené odpovědi může API ještě hlásit staré ID. Na serveru mohl selhat restart po výměně odkazu.
  await cil.prepni(k.puvodni, { puvodni: k.puvodni, nova: k.nova! });
  await pockejNaStart(cil, k.puvodni, cas);
  if (typeof await bezi(cil, brana.verze, cas, k.pred, brana.druh === 'server' ? 'server' : undefined) === 'string')
    throw Error('navrat-neoveren');
  return false;
}

// Zálohu zveřejníme až po dopsání. Při opakování přijmeme jen totožný obsah.
async function zapisSeznam(cesta: string, plan: Plan, p: Postup) {
  const nove = plan.brany.map((b, i) => i < p.i && b.automatika && p.historie.some(r =>
    r.web === b.web && r.ok && r.otisk === plan.otisk && r.cil === otisk(JSON.stringify({ ...b, verze: plan.verze })))
    ? { ...b, verze: plan.verze } : b);
  const pred = await readFile(cesta, 'utf8');
  const aktualni = JSON.stringify(registr(JSON.parse(pred)));
  if (aktualni === JSON.stringify(nove)) return;
  if (aktualni !== JSON.stringify(plan.brany)) throw Error('jiny-seznam');
  const zaloha = join(dirname(cesta), 'brany.' + plan.cislo + '.json');
  const docasny = cesta + '.' + randomUUID();
  const zapis = (s: string) => writeFile(docasny, s, { flag: 'wx', flush: true, mode: 0o600 });
  try {
    await zapis(pred);
    try { await link(docasny, zaloha); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || await readFile(zaloha, 'utf8') !== pred)
        throw Error('zaloha-seznamu');
    }
    await rm(docasny);
    await zapis(JSON.stringify(nove, null, 2) + '\n');
    if (await readFile(cesta, 'utf8') !== pred) throw Error('jiny-seznam');
    await rename(docasny, cesta);
  } finally { await rm(docasny, { force: true }); }
}

export type Predani = Vysledek | Chyba | { nedoruceno: Pokyn | null };
interface Volby {
  seznam?: string; data: string | (() => Promise<string>); brany?: Brana[]; verejny: KeyObject; schvaleni: Schvaleni; denik: string;
  cil(b: Brana): Cil; cas?: Cas; poZapisu?: Hlas; priKroku?: Hlas;
  server?(b: Brana, jenCti: boolean, data: string): Promise<Predani>;
}
export async function nasad(v: Volby) {
  const cas = v.cas ?? hodiny;
  const plan = podepsanyPlan(v.schvaleni, v.verejny);
  return sDenikem(v.denik, v.schvaleni, cas, async beh => {
    v.priKroku?.('-', 'registr');
    const brany = v.seznam ? JSON.parse(await readFile(v.seznam, 'utf8')) : v.brany;
    if (JSON.stringify(registr(brany)) !== JSON.stringify(plan.brany)) throw Error('jiny-seznam');
    v.priKroku?.('-', 'vydani');
    const data = typeof v.data === 'string' ? v.data : await v.data();
    const b = balik(data, plan);
    beh.uloz();
    const { p } = beh;
    const uloz = () => {
      beh.uloz();
      const web = plan.brany[p.i]?.web;
      if (web) v.poZapisu?.(web, p.pilotDo && p.krok?.faze !== 'vratit' ? 'den provozu' :
        p.server ? 'čekání na server' : p.krok?.faze ?? p.stav);
    };
    while (p.i < plan.brany.length) {
      const brana = plan.brany[p.i];
      if (!brana.automatika) { p.i++; uloz(); continue; }
      v.priKroku?.(brana.web, p.krok?.faze ?? 'pred');
      const vyprselo = cas.ted() >= plan.do;
      if (vyprselo && !p.krok && !p.server) throw Error('platnost');
      const cil = otisk(JSON.stringify({ ...brana, verze: plan.verze }));
      const drive = p.historie.find(r => r.cil === cil && r.otisk === plan.otisk && r.ok);
      const od = p.pilotDo ? p.pilotDo - 86_400_000 : cas.ted();
      let ok;
      if (brana.verze === plan.verze) {
        ok = !!drive;
        if (drive && brana.druh === 'cloudflare') {
          const worker = v.cil(brana);
          const stav = await worker.stav() === drive.krok?.nova ? await bezi(worker, plan.verze, cas) : 'neoverena-verze';
          const kod = typeof stav === 'string' ? stav :
            brana.skupina === 'pilot' && !plan.bezpecnostni && stav.stari > hodina ? 'fronta' : undefined;
          if (kod) p.chyba = { web: brana.web, krok: 'pred', kod };
          ok = !kod;
        }
        if (ok && brana.skupina === 'pilot' && !plan.bezpecnostni && cas.ted() < drive!.cas + 86_400_000) return 'ceka';
        if (ok) { p.i++; uloz(); continue; }
      } else if (brana.druh === 'server') {
        if (!v.server) throw Error('chybi-server');
        if (!p.server) {
          delete p.predano;
          p.server = true;
          uloz();
        }
        v.priKroku?.(brana.web, 'schranka');
        let stav = await v.server(brana, vyprselo || !!p.predano, data);
        if (stav === 'ceka') {
          if (!p.predano) { p.predano = true; uloz(); }
          return stav;
        }
        if (typeof stav === 'object' && 'nedoruceno' in stav) {
          // Po potvrzeném předání nestačí ani pozdější prázdná schránka.
          if (!vyprselo || p.predano) return 'ceka';
          const stary = stav.nedoruceno;
          if (stary && overPokyn(stary, v.verejny, brana.web, brana.url).cislo >= plan.cislo) throw Error('jiny-plan');
          stav = { web: brana.web, krok: 'schranka', kod: 'nedoruceno' };
        }
        delete p.predano;
        delete p.server;
        ok = stav === 'hotovo';
        if (!ok) p.chyba = typeof stav === 'object' ? stav : { web: brana.web, krok: 'server', kod: 'selhani-serveru' };
      } else {
        ok = await jedna(v.cil(brana), brana, b, plan, cas, { p, uloz, hlas: v.poZapisu, priKroku: v.priKroku });
        if (ok === 'ceka') return 'ceka';
        delete p.pilotDo;
      }
      p.historie = p.historie.filter(r => r.web !== brana.web);
      p.historie.push({ web: brana.web, cil, otisk: plan.otisk, cas: od, ok, krok: p.krok });
      delete p.krok;
      if (!ok) {
        p.chyba ??= { web: brana.web, krok: 'pred', kod: 'neoverena-verze' };
        p.stav = 'zastaveno';
        p.zapsatSeznam = !!v.seznam;
        uloz();
        return p.stav;
      }
      p.i++;
      uloz();
    }
    p.stav = 'hotovo';
    p.zapsatSeznam = !!v.seznam;
    uloz();
    return p.stav;
  }, async ({ p, uloz }) => {
    if (p.chyba) v.poZapisu?.(p.chyba.web, p.chyba.krok + ' ' + p.chyba.kod);
    if (!p.zapsatSeznam) return;
    v.priKroku?.('-', 'registr');
    if (!v.seznam) throw Error('jiny-seznam');
    await zapisSeznam(v.seznam, plan, p);
    delete p.zapsatSeznam;
    uloz();
  });
}
