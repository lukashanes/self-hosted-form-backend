import { VYCHOZI_LIMITY } from './limity';
import { platnyEmail } from './potvrzeni';
import { MAX_MB, TYPY } from './prilohy';
import { cs } from './texty';
import type { Site } from './typy';

export class ChybaNastaveni extends Error {}

const identifikator = /^[A-Z0-9_]+$/;
const pole = (k: string) => /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(k) &&
  !Object.hasOwn(Object.prototype, k) && !['prototype', 'fg_hp', 'cf-turnstile-response'].includes(k);
const text = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && !/[\x00-\x1f\x7f]/.test(s);
const kladne = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
function domena(s: string) {
  try {
    if (new URL('https://' + s).hostname !== s) return false;
  } catch { return false; }
  return s.length <= 253 && s.split('.').every(k => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(k));
}
const adresa = (s: string) => text(s) && platnyEmail(s) && domena(s.split('@')[1].toLowerCase()) && !/(^\.|\.\.|\.@)/.test(s);

/** Stejná kontrola pro JSON serveru i statické importy Workeru. Chyba neobsahuje hodnoty polí. */
export function overWeb(data: unknown, poradi = ''): Site {
  const s = data as Site;
  const chyba = (klic: string, proc: string): never => {
    const web = typeof s?.id === 'string' && /^[a-z0-9-]{1,40}$/.test(s.id) ? s.id : poradi;
    throw new ChybaNastaveni(`Neplatné nastavení webu ${web} – ${klic}: ${proc}.`);
  };
  function objekt(o: unknown, k: string, povoleno?: string[]) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return chyba(k, 'očekávám objekt');
    if (!Object.keys(o).length) chyba(k, 'prázdný objekt');
    for (const p of Object.keys(o))
      if (povoleno && !povoleno.includes(p)) chyba(k + '.' + p, 'neznámá volba');
  }
  function seznam(a: string[], k: string, platny: (x: string) => boolean, prazdny = false) {
    if (!Array.isArray(a) || (!prazdny && !a.length) || !a.every(x => text(x) && platny(x)) ||
      new Set(a).size !== a.length) chyba(k, 'očekávám seznam platných hodnot bez opakování');
  }
  objekt(s, 'web', ['id', 'title', 'hosts', 'turnstile', 'team', 'from', 'kopie', 'dev', 'tabulka', 'potvrzeni',
    'forms', 'vzhled', 'popisky', 'hodnoty', 'jazyk', 'texty', 'limity']);
  if (!text(s.id) || !/^[a-z0-9-]{1,40}$/.test(s.id)) chyba('id', 'povolena jsou malá písmena, číslice a pomlčky, nejvýš 40 znaků');
  if (!text(s.title)) chyba('title', 'chybí název webu');
  seznam(s.hosts, 'hosts', domena);
  if (!adresa(s.team)) chyba('team', 'neplatný e-mail týmu');
  if (!adresa(s.from)) chyba('from', 'neplatný e-mail odesílatele');
  if (s.kopie !== undefined) seznam(s.kopie, 'kopie', adresa, true);
  if (s.dev !== undefined && typeof s.dev !== 'boolean') chyba('dev', 'očekávám true nebo false');
  const od = s.from.split('@')[1].toLowerCase();
  if (!s.hosts.map(h => h.replace(/^www\./, '')).some(h => od === h || od.endsWith('.' + h) || (s.dev && h.endsWith('.' + od))))
    chyba('from', 'doména odesílatele nepatří webu');
  if (typeof s.turnstile !== 'string' || (s.turnstile && !identifikator.test(s.turnstile)))
    chyba('turnstile', 'neplatný název vazby');
  if (s.jazyk !== undefined && s.jazyk !== 'cs' && s.jazyk !== 'en') chyba('jazyk', 'povoleno cs nebo en');
  if (s.texty !== undefined) {
    objekt(s.texty, 'texty', Object.keys(cs));
    for (const [k, v] of Object.entries(s.texty)) {
      if (!text(v)) chyba('texty.' + k, 'chybí text');
      for (const znacka of v.match(/\{[^{}]*\}/g) ?? [])
        if (!cs[k as keyof typeof cs].includes(znacka)) chyba('texty.' + k, 'neznámá značka');
    }
  }
  if (s.limity !== undefined) {
    objekt(s.limity, 'limity', Object.keys(VYCHOZI_LIMITY));
    for (const [k, v] of Object.entries(s.limity))
      if (!kladne(v) || v > 2147483647 || (k === 'telo' && v > VYCHOZI_LIMITY.telo))
        chyba('limity.' + k, 'očekávám kladné celé číslo v mezích brány');
  }
  if (s.vzhled !== undefined) {
    objekt(s.vzhled, 'vzhled', ['hlavicka', 'akcent', 'tecka', 'pozadi', 'okraj', 'plocha', 'roh']);
    if (!s.vzhled.hlavicka || !s.vzhled.akcent) chyba('vzhled', 'chybí hlavička nebo akcent');
    for (const [k, v] of Object.entries(s.vzhled)) {
      if (k === 'roh' ? !(v === 0 || kladne(v)) : !text(v) || !/^#[a-f0-9]{6}$/i.test(v))
        chyba('vzhled.' + k, 'očekávám barvu #RRGGBB nebo nezáporný poloměr rohů');
    }
  }
  if (s.tabulka !== undefined) {
    objekt(s.tabulka, 'tabulka', ['klic', 'test']);
    if (!text(s.tabulka.klic) || !identifikator.test(s.tabulka.klic)) chyba('tabulka.klic', 'neplatný název vazby');
    if (s.tabulka.test !== undefined) seznam(s.tabulka.test, 'tabulka.test', h => s.hosts.includes(h), true);
  }
  objekt(s.forms, 'forms');
  const jmena = new Set<string>();
  for (const [id, f] of Object.entries(s.forms)) {
    const k = 'forms.' + id;
    if (!/^[a-z0-9-]{1,60}$/.test(id) || Object.hasOwn(Object.prototype, id)) chyba(k, 'neplatné ID formuláře');
    objekt(f, k, ['title', 'fields', 'files']);
    if (!text(f.title)) chyba(k + '.title', 'chybí název formuláře');
    objekt(f.fields, k + '.fields');
    for (const [jmeno, p] of Object.entries(f.fields)) {
      const cesta = k + '.fields.' + jmeno;
      if (!pole(jmeno)) chyba(cesta, 'neplatný název pole');
      jmena.add(jmeno);
      objekt(p, cesta, ['type', 'required', 'max']);
      if (!['text', 'email', 'phone', 'choice', 'number', 'consent'].includes(p.type)) chyba(cesta + '.type', 'neznámý typ');
      if (typeof p.required !== 'boolean') chyba(cesta + '.required', 'očekávám true nebo false');
      if (!kladne(p.max)) chyba(cesta + '.max', 'očekávám kladnou celou délku');
    }
    const a = f.files;
    if (a !== undefined) {
      objekt(a, k + '.files', ['pole', 'max', 'mb', 'typy']);
      seznam(a.pole, k + '.files.pole', p => pole(p) && p !== 'data' && !Object.hasOwn(f.fields, p));
      if (!kladne(a.max) || !Number.isFinite(a.mb) || a.mb <= 0 || a.mb > MAX_MB) chyba(k + '.files', 'neplatný počet nebo velikost příloh');
      if (a.typy !== undefined) seznam(a.typy, k + '.files.typy', t => Object.hasOwn(TYPY, t));
    }
  }
  for (const k of ['popisky', 'hodnoty'] as const) {
    const nastaveni = s[k];
    if (nastaveni === undefined) continue;
    objekt(nastaveni, k);
    for (const [p, v] of Object.entries(nastaveni)) {
      if (!jmena.has(p)) chyba(k + '.' + p, 'neznámé pole');
      if (k === 'hodnoty') objekt(v, k + '.' + p);
      if (k === 'popisky' ? !text(v) : !Object.values(v).every(text)) chyba(k + '.' + p, 'chybí text');
    }
  }
  const p = s.potvrzeni;
  if (p !== undefined) {
    objekt(p, 'potvrzeni', ['kontakt', 'formulare']);
    objekt(p.kontakt, 'potvrzeni.kontakt', ['email', 'telefon']);
    if (!adresa(p.kontakt.email) || !text(p.kontakt.telefon) || !/^\+[0-9 ]{9,20}$/.test(p.kontakt.telefon))
      chyba('potvrzeni.kontakt', 'chybí platný e-mail nebo telefon s předvolbou');
    objekt(p.formulare, 'potvrzeni.formulare');
    for (const [id, t] of Object.entries(p.formulare)) {
      const k = 'potvrzeni.formulare.' + id;
      if (!Object.hasOwn(s.forms, id) || !Object.values(s.forms[id].fields).some(f => f.type === 'email'))
        chyba(k, 'chybí formulář s e-mailovým polem');
      objekt(t, k, ['predmet', 'nadpis', 'odstavce']);
      if (!text(t.predmet) || !text(t.nadpis) || !Array.isArray(t.odstavce) || !t.odstavce.length || !t.odstavce.every(text))
        chyba(k, 'chybí předmět, nadpis nebo odstavce');
    }
  }
  return s;
}

export function overWeby(data: unknown[]): Site[] {
  if (!Array.isArray(data) || !data.length) throw new ChybaNastaveni('Registr webů je prázdný.');
  const id = new Set<string>();
  return Array.from(data, (x, i) => {
    const s = overWeb(x, '#' + (i + 1));
    if (!s.turnstile) throw new ChybaNastaveni('Web ' + s.id + ' – chybí název vazby turnstile.');
    if (id.has(s.id)) throw new ChybaNastaveni('Duplicitní ID webu ' + s.id);
    id.add(s.id);
    return s;
  });
}

export function nactiWeb(json: string) {
  let data: unknown;
  try { data = JSON.parse(json); }
  catch { throw new ChybaNastaveni('Nastavení webu WEB_JSON není platný JSON.'); }
  return overWeb(data);
}
