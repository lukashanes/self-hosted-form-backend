import type { Pool } from 'pg';
import { transakce } from '../uloziste/ukoly-postgres';
import { totoznost, znackaR2 } from '../uloziste/totoznost';

declare const VERZE_BRANY: string;
export const verze = typeof VERZE_BRANY === 'undefined' ? 'vyvoj' : VERZE_BRANY;
const okno = 300_000;

async function kontrola(req: Request, web: string, klic: unknown,
  zkus: (nonce: string, doKdy: number, id: string) => Promise<number>) {
  const chyba = () => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const cas = req.headers.get('X-Cas') || '', nonce = req.headers.get('X-Nonce') || '', mac = req.headers.get('X-Podpis') || '';
  const cesta = '/kontrola/' + web, url = new URL(req.url);
  if (req.method !== 'GET' || url.pathname !== cesta || url.search || typeof klic !== 'string' || klic.length < 32 ||
    !/^\d{13}$/.test(cas) || Math.abs(Date.now() - Number(cas)) > okno ||
    !/^[a-f0-9-]{36}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(mac)) return chyba();
  try {
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', enc.encode(klic), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!await crypto.subtle.verify('HMAC', k, Uint8Array.from(mac.match(/../g)!, x => parseInt(x, 16)),
      enc.encode(['GET', cesta, cas, nonce].join('\n')))) return chyba();
    const stari = await zkus(nonce, Number(cas) + okno, 'TEST-' + crypto.randomUUID());
    return Response.json({ verze, stari, nonce }, { headers: { 'Cache-Control': 'no-store' } });
  } catch { return chyba(); }
}

// Zkušební podání bez úkolů vznikne a zanikne v téže transakci.
const vloz = `INSERT INTO podani (id, formular, prijato, stav, pole, stranka, otisk, zdroj, smazat_po, turnstile, zapis)
  VALUES (?, 'TEST', 0, 'neovereno', '{}', '', 'TEST', 'zive', 0, '', 'TEST')`;
const precti = "SELECT id, (SELECT min(vytvoreno) FROM ukoly WHERE stav = 'ceka') od FROM podani WHERE id = ?";
function stari(r: { id: string; od: number | string | null }, id: string) {
  if (r.id !== id) throw Error('zkouska');
  return r.od === null ? 0 : Math.max(0, Date.now() - Number(r.od));
}

export function kontrolaD1(req: Request, web: string, klic: unknown, db: D1Database, bucket: R2Bucket) {
  return kontrola(req, web, klic, async (nonce, konec, id) => {
    await totoznost(db, web, znackaR2(bucket, web), false);
    const [podpis, , cteni] = await db.batch<{ id: string; od: number | null }>([
      db.prepare('INSERT INTO podpisy SELECT ?, ? FROM totoznost WHERE web = ? RETURNING nonce').bind(nonce, konec, web),
      db.prepare(vloz).bind(id), db.prepare(precti).bind(id), db.prepare('DELETE FROM podani WHERE id = ?').bind(id),
    ]);
    if (!podpis.results.length) throw Error('totoznost');
    return stari(cteni.results[0], id);
  });
}

export function kontrolaPg(req: Request, web: string, klic: unknown, db: Pool) {
  return kontrola(req, web, klic, (nonce, konec, id) => transakce(db, async c => {
    if (!(await c.query('INSERT INTO podpisy SELECT $1, $2 FROM totoznost WHERE web = $3', [nonce, konec, web])).rowCount)
      throw Error('totoznost');
    await c.query(vloz.replace('?', '$1'), [id]);
    const r = await c.query(precti.replace('?', '$1'), [id]);
    await c.query('DELETE FROM podani WHERE id = $1', [id]);
    return stari(r.rows[0], id);
  }));
}
