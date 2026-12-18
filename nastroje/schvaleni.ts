import { sign, verify, type KeyObject } from 'node:crypto';
import { jeVerze, otisk } from './vydani';

const skupiny = ['test', 'pilot', 'vlastni', 'klient'] as const;
export type Brana = {
  web: string; verze: string; poradi: number; skupina: typeof skupiny[number]; automatika: boolean;
  klic: string; url: string;
} & ({ druh: 'server' } | { druh: 'cloudflare'; ucet: string; worker: string; d1: string });

export interface Plan {
  verze: string; otisk: string; brany: Brana[]; od: number; do: number; cislo: number; bezpecnostni: boolean;
}
export interface Schvaleni { plan: Plan; podpis: string }
type Otisky = Omit<Plan, 'brany'> & { brany: string[] };
export interface Pokyn { plan: Otisky; podpis: string; brana: Brana }

function pole(o: object, nazvy: string) {
  if (!o || typeof o !== 'object' || Array.isArray(o) ||
      Object.keys(o).length !== nazvy.split(' ').length || !nazvy.split(' ').every(k => Object.hasOwn(o, k))) throw Error('schema');
}
const kladne = (n: number) => Number.isSafeInteger(n) && n > 0;
const odpovida = (s: string, vzor: RegExp) => typeof s === 'string' && vzor.test(s);

export function registr(data: unknown): Brana[] {
  if (!Array.isArray(data) || data.length < 2) throw Error('registr');
  const brany: Brana[] = data;
  const cil = new Set<string>(), weby = new Set<string>(), databaze = new Set<string>();
  for (const [i, b] of brany.entries()) {
    pole(b, 'web verze poradi skupina automatika klic url druh' + (b.druh === 'cloudflare' ? ' ucet worker d1' : ''));
    const pred = brany[i - 1];
    if (!odpovida(b.web, /^[a-z0-9-]{1,40}$/) || weby.has(b.web) || !jeVerze(b.verze) ||
      !kladne(b.poradi) || typeof b.automatika !== 'boolean' || !odpovida(b.klic, /^[A-Z][A-Z0-9_]{1,63}$/) ||
      !odpovida(b.url, /^https:\/\/[a-z0-9.-]+$/) || new URL(b.url).origin !== b.url ||
      !skupiny.includes(b.skupina) || (i < 2 ? b.skupina !== skupiny[i] || !b.automatika
        : skupiny.indexOf(b.skupina) < 2) ||
      (pred && (pred.poradi >= b.poradi || skupiny.indexOf(pred.skupina) > skupiny.indexOf(b.skupina))))
      throw Error('neplatna-brana');
    weby.add(b.web);
    if (b.druh === 'cloudflare') {
      if (!odpovida(b.ucet, /^[a-f0-9]{32}$/) || !odpovida(b.worker, /^[a-z0-9-]{1,63}$/) ||
        !odpovida(b.d1, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/) || databaze.has(b.d1)) throw Error('cloudflare');
      databaze.add(b.d1);
    } else if (b.druh !== 'server') throw Error('druh');
    const k = b.druh === 'server' ? b.url + '/' + b.web : b.ucet + '/' + b.worker;
    if (cil.has(k)) throw Error('duplicitni-cil');
    cil.add(k);
  }
  return brany;
}

// Server dostane svůj řádek a uspořádané otisky seznamu. Cizí nastavení zůstane u obsluhy.
const radek = (b: Brana) => otisk(JSON.stringify(b));
function otisky(p: Plan): Otisky {
  return { ...p, brany: registr(p.brany).map(radek) };
}
function zprava(p: Otisky) {
  pole(p, 'verze otisk brany od do cislo bezpecnostni');
  if (!Array.isArray(p.brany) || !p.brany.every(s => odpovida(s, /^[a-f0-9]{64}$/))) throw Error('otisky-bran');
  if (!jeVerze(p.verze) || !odpovida(p.otisk, /^[a-f0-9]{64}$/) || typeof p.bezpecnostni !== 'boolean' ||
    !kladne(p.cislo) || !kladne(p.od) || !kladne(p.do) || p.od >= p.do) throw Error('plan');
  return Buffer.from('brana-vydani-1\n' + JSON.stringify(p));
}

export function podepis(plan: Plan, klic: KeyObject): Schvaleni {
  if (klic.type !== 'private' || klic.asymmetricKeyType !== 'ed25519') throw Error('klic');
  return { plan, podpis: sign(null, zprava(otisky(plan)), klic).toString('base64') };
}

function overPodpis(p: Otisky, podpis: string, klic: KeyObject) {
  if (klic.type !== 'public' || klic.asymmetricKeyType !== 'ed25519' || !odpovida(podpis, /^[A-Za-z0-9+/]{86}==$/) ||
    !verify(null, zprava(p), klic, Buffer.from(podpis, 'base64'))) throw Error('podpis');
}

export function podepsanyPlan(s: Schvaleni, klic: KeyObject) {
  pole(s, 'plan podpis');
  overPodpis(otisky(s.plan), s.podpis, klic);
  return s.plan;
}

export function over(s: Schvaleni, klic: KeyObject, ted: number) {
  const p = podepsanyPlan(s, klic);
  if (ted < p.od || ted >= p.do) throw Error('platnost');
  return p;
}

export function pokyn(s: Schvaleni, brana: Brana): Pokyn {
  return { plan: otisky(s.plan), podpis: s.podpis, brana };
}

export function overPokyn(s: Pokyn, klic: KeyObject, web: string, url: string) {
  pole(s, 'plan podpis brana');
  overPodpis(s.plan, s.podpis, klic);
  const b = s.brana;
  if (!s.plan.brany.includes(radek(b)) || b.druh !== 'server' || !b.automatika || b.web !== web || b.url !== url)
    throw Error('jiny-server');
  return s.plan;
}
