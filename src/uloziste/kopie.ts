import { den, nasledujici, predchozi, sLhutou } from '../jadro/cas';
import { sha256 } from '../jadro/prilohy';
import { odmitnutoMeta } from './metadata';
import { prenosD1 } from './prenos-d1';
import { ChybaPrevodu, obsah, platneId, preved, type Zaznam } from './prevod';

export function kopie(db: D1Database, bucket: R2Bucket, web: string, now: () => number = Date.now) {
  const proslo = (cas: string) => Date.parse(cas) + 1095 * 86_400_000 <= now();
  const prenos = prenosD1(db, web);
  const kurzor = 'limity/' + web + '/prechod/';
  const chyba = (id: string, e: unknown) =>
    console.warn('kopie', web, platneId(id) ? id : 'nezname-id', e instanceof ChybaPrevodu ? e.message : 'chyba-uloziste');

  async function precti(o: R2ObjectBody) {
    return preved(web, o.key, new Uint8Array(await o.arrayBuffer()), o.customMetadata ?? {}, async k => {
      const f = await bucket.get(k);
      if (!f) throw new ChybaPrevodu('chybi-priloha');
      return { otisk: await sha256(await f.arrayBuffer()), bajtu: f.size };
    });
  }

  function metadata(r: Zaznam) {
    const p = r.podani;
    return { otisk: r.otisk, stav: p.stav, cas: p.prijato_utc, formular: p.formular,
      prilohy: String(r.otisky.length), odmitnuto: odmitnutoMeta(p.odmitnute ?? []) ?? '[]' };
  }

  async function potvrd(id: string, zapis: string) {
    // Po povýšení patří požadavek na kopii už novější verzi.
    await db.prepare(`DELETE FROM udalosti WHERE podani_id = ? AND co IN ('do-r2','jen-d1')
      AND EXISTS (SELECT 1 FROM podani WHERE id = ? AND zapis = ?)`).bind(id, id, zapis).run();
  }

  async function doD1(klic: string) {
    const o = await bucket.get(klic);
    if (!o) throw new ChybaPrevodu('chybi-podani');
    const drive = await precti(o);
    if (proslo(drive.podani.prijato_utc)) return;
    if (await prenos.vloz(drive) === 'vlozeno') return;
    const id = drive.podani.id;
    const r = await prenos.nacti(id);
    if (!r || r.otisk !== drive.otisk) throw new ChybaPrevodu('soubeh');
    if (await obsah(drive) !== await obsah(r)) {
      // Na původním klíči zůstanou i značky pošty a Tabulky. Při souběhu čteme příště znovu.
      const meta: Record<string, string> = { ...o.customMetadata, ...metadata(r), slouceno: 'ano', turnstile: r.podani.stav };
      if (!r.podani.cesta) delete meta.cesta;
      if (!await bucket.put(klic, JSON.stringify(r.podani), { onlyIf: { etagMatches: o.etag },
        customMetadata: meta, httpMetadata: { contentType: 'application/json' } })) throw new ChybaPrevodu('soubeh');
    }
    await potvrd(id, r.zapis);
  }

  async function doR2(id: string) {
    const r = await prenos.nacti(id);
    if (!r || r.zdroj === 'import') return;
    const p = r.podani;
    const dnes = den(Date.parse(p.prijato_utc));
    const klic = `podani/${web}/${dnes}/${id}.json`;
    // Při opakování přes půlnoc může stará strana držet totéž podání v sousedním dni.
    for (const d of [predchozi(dnes), nasledujici(dnes)]) {
      const drive = await bucket.head(`podani/${web}/${d}/${id}.json`);
      if (drive) return doD1(drive.key);
    }
    const nova = await bucket.put(klic, JSON.stringify(p), {
      onlyIf: { etagDoesNotMatch: '*' }, customMetadata: { ...metadata(r), kopie: 'd1', email: 'ne' },
      httpMetadata: { contentType: 'application/json' },
    });
    if (!nova) return doD1(klic);
    await potvrd(id, r.zapis);
  }

  async function dobehniR2(vratit: boolean) {
    const k = kurzor + 'r2';
    const za = Number((await bucket.head(k))?.customMetadata?.za ?? 0);
    const { results } = await db.prepare(`SELECT rowid, podani_id FROM udalosti
      WHERE (co = 'do-r2' OR (? AND co = 'jen-d1')) AND rowid > ? ORDER BY rowid LIMIT 20`)
      .bind(Number(vratit), za).all<{ rowid: number; podani_id: string }>();
    for (const r of results) await sLhutou(doR2(r.podani_id)).catch(e => chyba(r.podani_id, e));
    if (za || results.length === 20) await bucket.put(k, '', {
      customMetadata: { za: results.length === 20 ? String(results[19].rowid) : '0' },
    });
  }

  // Záměr je přímo v metadatech původního podání. Po pádu není potřeba samostatná fronta v R2.
  async function dobehniD1() {
    const k = kurzor + 'd1';
    const startAfter = (await bucket.head(k))?.customMetadata?.za || undefined;
    const { objects, truncated } = await bucket.list({ prefix: 'podani/' + web + '/', startAfter, limit: 500, include: ['customMetadata'] });
    const radky = objects.filter(o => !o.key.endsWith('-zaloha.json'));
    const id = (o: R2Object) => o.key.split('/').pop()!.replace(/\.json$/, '');
    let za = truncated ? objects.at(-1)?.key : '';
    if (radky.length) {
      const { results } = await db.prepare(`SELECT id, otisk, stav, prijato,
        EXISTS (SELECT 1 FROM udalosti WHERE podani_id = podani.id AND co IN ('jen-d1','do-r2')) vlastni,
        (SELECT count(*) FROM prilohy WHERE podani_id = podani.id) priloh
        FROM podani WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify(radky.map(id))).all<{ id: string; otisk: string; stav: string; prijato: number; priloh: number; vlastni: number }>();
      const hotove = new Map(results.map(r => [r.id, r]));
      let pocet = 0;
      for (const o of radky) {
        const r = hotove.get(id(o)), m = o.customMetadata ?? {};
        if (proslo(m.cas)) continue;
        // Bez požadavku na kopii pouze sjednotíme už přijaté dvojice.
        if (!m.doD1 && (!r || (!m.otisk && !r.vlastni))) continue;
        if (r && !r.vlastni && r.otisk === m.otisk && r.stav === m.stav &&
          r.prijato === Date.parse(m.cas) && r.priloh === Number(m.prilohy)) continue;
        await sLhutou(doD1(o.key)).catch(e => chyba(id(o), e));
        if (++pocet === 20) { za = o.key; break; }
      }
    }
    if (za || startAfter) await bucket.put(k, '', { customMetadata: { za: za ?? '' } });
  }
  return { doD1, doR2, dobehniD1, dobehniR2 };
}
