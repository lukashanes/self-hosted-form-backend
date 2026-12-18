import { createHmac, timingSafeEqual, type KeyObject } from 'node:crypto';
import { hodiny, jedna, ProsleSchvaleni, sDenikem, type Cas, type Cil, type Predani, type Vysledek } from './nasad';
import { overPokyn, pokyn, type Brana, type Pokyn, type Schvaleni } from './schvaleni';
import { balik } from './vydani';
import { kodChyby, type Chyba } from './chyby';

export interface Schranka {
  cti(jmeno: string): Promise<string | undefined>;
  uloz(jmeno: string, obsah: string): Promise<void>;
}

// Soukromé úložiště s oddělenými právy pro každý web. Server navazuje jen odchozí spojení.
export function schranka(url: string, web: string, token: string): Schranka {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(url) || !/^[a-z0-9-]{1,40}$/.test(web) || !token) throw Error('schranka');
  const posli = (jmeno: string, body?: string) => fetch(url + '/' + web + '/' + jmeno, {
    method: body === undefined ? 'GET' : 'PUT', body, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: 'Bearer ' + token, 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
  });
  return {
    async cti(jmeno) {
      const r = await posli(jmeno);
      if (r.status === 404) return;
      if (!r.ok) throw Error('cteni-schranky');
      return r.text();
    },
    async uloz(jmeno, obsah) {
      if (!(await posli(jmeno, obsah)).ok) throw Error('zapis-schranky');
    },
  };
}

function potvrzeni(klic: string, s: Pokyn, stav: Vysledek, chyba?: Chyba) {
  if (klic.length < 32) throw Error('klic-potvrzeni');
  return createHmac('sha256', klic).update(JSON.stringify(chyba ? [s, stav, chyba] : [s, stav])).digest();
}

export async function predej(u: Schranka, b: Brana, klic: string, s: Schvaleni, data: string, jenCti = false): Promise<Predani> {
  if (klic.length < 32) throw Error('klic-potvrzeni');
  const prikaz = pokyn(s, b);
  const zprava = await u.cti('vysledek-' + s.plan.cislo);
  if (zprava !== undefined) {
    const { stav, mac, chyba } = JSON.parse(zprava);
    if (!['hotovo', 'zastaveno'].includes(stav) || !/^[a-f0-9]{64}$/.test(mac) ||
      !timingSafeEqual(potvrzeni(klic, prikaz, stav, chyba), Buffer.from(mac, 'hex'))) throw Error('potvrzeni-serveru');
    if (stav === 'zastaveno' && chyba) {
      const krok = ['pred', 'zaloha', 'migrace', 'nahrani', 'zkouska', 'prepnout', 'kontrola', 'priprava']
        .includes(chyba.krok) ? chyba.krok : 'server';
      return { web: b.web, krok, kod: kodChyby(Error(chyba.kod)) };
    }
    return stav;
  }
  if (jenCti) {
    const text = await u.cti('schvaleni');
    if (text === undefined) return { nedoruceno: null };
    const posledni: Pokyn = JSON.parse(text);
    if (!posledni) throw Error('jiny-plan');
    if (JSON.stringify(posledni) === JSON.stringify(prikaz)) return 'ceka';
    return { nedoruceno: posledni };
  }
  await u.uloz(s.plan.otisk, data);
  await u.uloz('schvaleni', JSON.stringify(prikaz));
  return 'ceka';
}

interface Volby {
  schranka: Schranka; web: string; url: string; verejny: KeyObject; klic: string;
  denik: string; cil: Cil; cas?: Cas; hlas?(web: string, krok: string): void;
  priKroku?(web: string, krok: string): void;
}
export async function aktualizuj(v: Volby): Promise<Vysledek> {
  const cas = v.cas ?? hodiny;
  const text = await v.schranka.cti('schvaleni');
  if (text === undefined) return 'ceka';
  const s: Pokyn = JSON.parse(text);
  const plan = overPokyn(s, v.verejny, v.web, v.url);
  if (v.klic.length < 32) throw Error('klic-potvrzeni');
  const oznam = async (stav: Vysledek, chyba?: Chyba) => {
    v.priKroku?.(v.web, 'schranka');
    if (chyba) v.hlas?.(v.web, chyba.krok + ' ' + chyba.kod);
    const mac = potvrzeni(v.klic, s, stav, chyba).toString('hex');
    const jmeno = 'vysledek-' + plan.cislo, obsah = JSON.stringify({ stav, mac, chyba });
    if (await v.schranka.cti(jmeno) !== obsah) await v.schranka.uloz(jmeno, obsah);
  };
  const stav = await sDenikem(v.denik, s, cas, async beh => {
    beh.uloz();
    let b;
    if ((!beh.p.krok || beh.p.krok.faze === 'priprava') && cas.ted() < plan.do) {
      const data = await v.schranka.cti(plan.otisk);
      if (!data) throw Error('chybi-balik');
      b = balik(data, plan);
    }
    const ok = await jedna(v.cil, s.brana, b, plan, cas, { ...beh, hlas: v.hlas, priKroku: v.priKroku });
    if (ok === 'ceka') return 'ceka';
    delete beh.p.pilotDo;
    beh.p.stav = ok ? 'hotovo' : 'zastaveno';
    beh.p.historie = [{ web: v.web, cil: v.web, otisk: plan.otisk, cas: cas.ted(), ok, krok: beh.p.krok }];
    delete beh.p.krok;
    beh.uloz();
    return beh.p.stav;
  }, async ({ p }) => oznam(p.stav, p.chyba)).catch(async e => {
    if (e instanceof ProsleSchvaleni) await oznam(e.vysledek);
    throw e;
  });
  return stav;
}
