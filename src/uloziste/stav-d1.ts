import { sLhutou } from '../jadro/cas';
import { pocetKopii } from '../soubory/nouzova';

const OKNO = 300_000;
const nenalezeno = () => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });

/** HMAC-SHA256 v hex nad metodou, celou URL, časem v sekundách a nonce, oddělenými LF. */
export async function stavD1(db: D1Database, req: Request, web: string, klic: string, verze: string, now: number, bucket: R2Bucket) {
  const url = new URL(req.url);
  const cas = req.headers.get('X-Cas') || '', nonce = req.headers.get('X-Nonce') || '', mac = req.headers.get('X-Podpis') || '';
  if (req.method !== 'GET' || url.pathname !== '/stav/' + web || url.search || !klic || klic.length < 32 ||
    !/^\d{10}$/.test(cas) || Math.abs(now - Number(cas) * 1000) > OKNO ||
    !/^[a-zA-Z0-9_-]{16,100}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(mac)) return nenalezeno();
  try {
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', enc.encode(klic), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const podpis = Uint8Array.from(mac.match(/../g)!, x => parseInt(x, 16));
    if (!await crypto.subtle.verify('HMAC', k, podpis, enc.encode([req.method, req.url, cas, nonce].join('\n')))) return nenalezeno();
    const ulozeno = await db.prepare('INSERT OR IGNORE INTO podpisy (nonce, vyprsi) SELECT ?, ? FROM totoznost WHERE web = ?')
      .bind(nonce, Number(cas) * 1000 + OKNO, web).run();
    if (!ulozeno.meta.changes) return nenalezeno();

    const [pocty, chyba] = await db.batch([
      db.prepare(`SELECT (SELECT count(*) FROM podani) podani, (SELECT count(*) FROM podani WHERE stav = 'neovereno') neovereno,
        (SELECT count(*) FROM prilohy) prilohy, count(*) FILTER (WHERE stav = 'ceka') ceka,
        count(*) FILTER (WHERE stav = 'odlozeno') odlozeno, count(*) FILTER (WHERE stav = 'hotovo') hotovo,
        max(0, ? - min(vytvoreno) FILTER (WHERE stav = 'ceka')) nejstarsi_ms FROM ukoly`).bind(now),
      db.prepare(`SELECT cas, co AS kod FROM udalosti WHERE co IN ('chyba-tym','chyba-potvrzeni','chyba-tabulka','chyba-prilohy')
        ORDER BY cas DESC, rowid DESC LIMIT 1`),
    ]);
    const pocet = (stav: 'ceka' | 'vadne') => sLhutou(pocetKopii(bucket, web, stav)).catch(() => null);
    const [nouzove, vadne] = await Promise.all([pocet('ceka'), pocet('vadne')]);
    return Response.json({ verze, ...pocty.results[0] as object, nouzove, vadne, posledni_chyba: chyba.results[0] || null },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return nenalezeno();
  }
}
