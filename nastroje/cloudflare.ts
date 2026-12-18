// Připravené pro vazby Workeru. Vzdálený Cloudflare není ověřený.
import { prenosD1 } from '../src/uloziste/prenos-d1';
import { totoznost, znackaR2 } from '../src/uloziste/totoznost';
import { slozky } from './archiv';
import type { UlozistePrechodu, Objekt } from './prikazy';

export function cloudflare(bucket: R2Bucket, db: D1Database, web: string, zaloha?: D1Database): UlozistePrechodu {
  async function* zdroj(): AsyncGenerator<Objekt> {
    for (const slozka of slozky(web)) {
      let cursor: string | undefined;
      do {
        const strana = await bucket.list({ prefix: slozka + '/', cursor, include: ['customMetadata'] });
        for (const { key } of strana.objects) {
          const o = await bucket.get(key);
          if (!o) throw Error('chybi-objekt');
          yield { klic: key, meta: o.customMetadata ?? {}, data: new Uint8Array(await o.arrayBuffer()) };
        }
        cursor = strana.truncated ? strana.cursor : undefined;
      } while (cursor);
    }
    if (!zaloha) return;
    let za = 0;
    for (;;) {
      const { results } = await zaloha.prepare('SELECT rowid, * FROM zaloha WHERE web = ? AND rowid > ? ORDER BY rowid LIMIT 100')
        .bind(web, za).all<{ rowid: number; klic: string; otisk: string; telo: string; id: string; stav: string }>();
      for (const { telo, ...r } of results) {
        za = r.rowid;
        yield { klic: r.klic, meta: { otisk: r.otisk }, zaloha: r, data: Uint8Array.from(new TextEncoder().encode(telo)) };
      }
      if (results.length < 100) break;
    }
  }
  return {
    ...prenosD1(db, web), zdroj, ziveKopie: true,
    overWeb: zalozit => totoznost(db, web, znackaR2(bucket, web), zalozit),
    async soubor(klic) {
      const o = await bucket.get(klic);
      return o ? new Uint8Array(await o.arrayBuffer()) : null;
    },
    async pridej(klic, data, typ) {
      return !!await bucket.put(klic, data, { onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: typ } });
    },
  };
}
