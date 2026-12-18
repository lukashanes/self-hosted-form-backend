import { den, nasledujici, predchozi, prahaCas, pulnoc } from '../jadro/cas';
import { DUVOD, sha256 } from '../jadro/prilohy';
import type { Podani } from '../jadro/typy';

export interface Zaznam {
  podani: Podani;
  otisk: string;
  otisky: string[];
  email: string;
}

export class ChybaPrevodu extends Error {}
export const otiskJson = (x: unknown) => sha256(new TextEncoder().encode(JSON.stringify(x)));
export const platneId = (id: string) => /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|TEST-[A-Za-z0-9-]{1,60})$/.test(id);

// Porovnání zahrnuje i údaje, které se do otisku pro opakování požadavku nepočítají.
function serad(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(serad);
  if (!x || typeof x !== 'object') return x;
  return Object.fromEntries(Object.keys(x).sort().map(k => [k, serad((x as Record<string, unknown>)[k])]));
}
export const obsah = (r: Zaznam) => otiskJson(serad([r.podani, r.otisk, r.otisky]));

// Při dvou úplných sadách ponecháme původní klíče R2. Druhý pokus uklidí až cron.
export function sluc(db: Zaznam, r2: Zaznam): Zaznam {
  const a = db.podani, b = r2.podani;
  if (db.otisk !== r2.otisk || a.id !== b.id || a.web !== b.web || a.formular !== b.formular ||
      JSON.stringify(serad(a.pole)) !== JSON.stringify(serad(b.pole)) ||
      (a.stav === 'podezrele') !== (b.stav === 'podezrele') ||
      (db.otisky.length && r2.otisky.length && JSON.stringify(db.otisky) !== JSON.stringify(r2.otisky)))
    throw new ChybaPrevodu('kolize-id');
  const drive = a.prijato_utc < b.prijato_utc ? a : b;
  const overeni = a.stav === 'overeno' && b.stav !== 'overeno' ? a : b;
  const soubory = db.otisky.length && !r2.otisky.length ? db : r2;
  const podani = { ...b, prijato_utc: drive.prijato_utc, prijato_praha: drive.prijato_praha,
    stav: overeni.stav, turnstile: overeni.turnstile, prilohy: soubory.podani.prilohy, odmitnute: soubory.podani.odmitnute };
  if (!a.cesta || !b.cesta) delete podani.cesta;
  return { ...r2, podani, otisky: soubory.otisky };
}

export async function preved(web: string, klic: string, data: Uint8Array, meta: Record<string, string>,
  soubor: (klic: string) => Promise<{ otisk: string; bajtu: number }>, zaloha = false): Promise<Zaznam> {
  const cesta = /^(podani|podezrele)\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/([^/]+)\.json$/.exec(klic);
  let p: Podani;
  try {
    p = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data));
  } catch {
    throw new ChybaPrevodu('neplatny-json');
  }
  if (!cesta || !p || p.web !== web || cesta[2] !== web || !platneId(p.id) ||
      (p.id !== cesta[4] && p.id + '-zaloha' !== cesta[4])) throw new ChybaPrevodu('nesouhlasi-klic');
  const denKlice = cesta[3];
  const cas = p.prijato_utc || meta.cas ? Date.parse(p.prijato_utc || meta.cas) : pulnoc(denKlice);
  if (!Number.isFinite(cas) || (den(cas) !== denKlice && !(meta.slouceno && nasledujici(den(cas)) === denKlice)))
    throw new ChybaPrevodu('neplatny-cas');
  const stav = p.stav ?? (cesta[1] === 'podezrele' ? 'podezrele' : meta.stav);
  const email = meta.email ?? 'ne';
  if (!['ano', 'ne', 'ceka', 'limit'].includes(email)) throw new ChybaPrevodu('neplatny-email-stav');
  if (!['neovereno', 'overeno', 'podezrele'].includes(stav) || typeof p.formular !== 'string' || !p.formular ||
      !p.pole || typeof p.pole !== 'object' || Array.isArray(p.pole) || Object.values(p.pole).some(v => typeof v !== 'string') ||
      typeof (p.stranka ?? '') !== 'string' || typeof (p.turnstile ?? '') !== 'string' ||
      (p.past && p.past !== 'vyplnena') || (p.cesta && p.cesta !== 'zaloha') ||
      (p.odmitnute && (!Array.isArray(p.odmitnute) || p.odmitnute.some(f => !f || typeof f.nazev !== 'string' || !Object.hasOwn(DUVOD, f.duvod)))) ||
      (p.prilohy && !Array.isArray(p.prilohy))) throw new ChybaPrevodu('neplatna-pole');
  // Povýšení po půlnoci nemění den podání ani klíč dříve uloženého souboru.
  const dny = meta.slouceno === 'ano' || meta.kopie === 'd1'
    ? [denKlice, predchozi(denKlice), nasledujici(denKlice)] : [denKlice];
  const otisky: string[] = [];
  for (const f of p.prilohy ?? []) {
    if (!f || typeof f.klic !== 'string' || !dny.some(d => f.klic.startsWith(`prilohy/${web}/${d}/${p.id}/`)) ||
        ![f.pole, f.nazev, f.typ].every(s => typeof s === 'string') || !Number.isSafeInteger(f.bajtu))
      throw new ChybaPrevodu('neplatna-priloha');
    const s = await soubor(f.klic);
    const vNazvu = /-(\w{64})\.[a-z]+$/.exec(f.klic)?.[1];
    if (s.bajtu !== f.bajtu || (vNazvu && vNazvu !== s.otisk)) throw new ChybaPrevodu('poskozena-priloha');
    otisky.push(s.otisk);
  }
  const podani: Podani = {
    id: p.id, web, formular: p.formular, stav, pole: p.pole, stranka: p.stranka ?? '',
    turnstile: p.turnstile ?? meta.turnstile ?? stav, prijato_utc: new Date(cas).toISOString(), prijato_praha: prahaCas(cas),
    ...(p.past ? { past: p.past } : {}), ...(zaloha || p.cesta || meta.cesta === 'zaloha' ? { cesta: 'zaloha' as const } : {}),
    ...(p.prilohy?.length ? { prilohy: p.prilohy } : {}), ...(p.odmitnute?.length ? { odmitnute: p.odmitnute } : {}),
  };
  const soubory = (p.prilohy ?? []).map((f, i) => [f.pole, f.nazev, otisky[i]]);
  const otisk = meta.otisk || await otiskJson([p.id, p.formular, stav === 'podezrele', p.pole, soubory]);
  return { podani, otisk, otisky, email };
}
