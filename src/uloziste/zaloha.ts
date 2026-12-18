import type { Podani } from '../jadro/typy';
import { KVOTA_ZALOHY, kvotaZalohy, type Limity } from '../jadro/limity';

export { KVOTA_ZALOHY };
export type Kategorie = keyof typeof KVOTA_ZALOHY;
export type VysledekZalohy = 'ulozeno' | 'duplicita' | 'kolize' | 'kvota';

/** JSON.parse i úložiště mohou v chybě zopakovat část podání. Do logu a souhrnu patří jen známé kódy. */
export function chybaUloziste(e: unknown) {
  if (e instanceof SyntaxError) return 'neplatny-json';
  const kody = ['timeout', 'neznamy-web', 'neznamy-formular', 'kolize-zalohy',
    'chybi-zaznam-po-podminenem-zapisu', 'e-mailova-rezervace-nepotvrzena-v-metadatech'];
  return e instanceof Error && kody.includes(e.message) ? e.message : 'neznamy';
}

/** Uloží podání do D1. Kvóta a zápis jsou jeden příkaz, takže souběh kvótu nepřekročí. */
export async function ulozZalohu(db: D1Database, l: Limity, z: { web: string; id: string; den: string; klic: string; kategorie: Kategorie; zaznam: Podani; otisk: string; now: number }): Promise<VysledekZalohy> {
  const vlozeno = await db
    .prepare(
      `INSERT OR IGNORE INTO zaloha (web, id, den, klic, telo, otisk, kategorie, stav, pokusy, vytvoreno)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'ceka', 0, ?
       WHERE (SELECT COUNT(*) FROM zaloha WHERE web = ? AND den = ? AND kategorie = ? AND stav != 'obnoveno') < ?`,
    )
    .bind(z.web, z.id, z.den, z.klic, JSON.stringify(z.zaznam), z.otisk, z.kategorie, new Date(z.now).toISOString(), z.web, z.den, z.kategorie, kvotaZalohy(l, z.kategorie))
    .run();
  if (vlozeno.meta.changes) return 'ulozeno';
  const stary = await db.prepare('SELECT otisk FROM zaloha WHERE web = ? AND id = ?').bind(z.web, z.id).first<{ otisk: string }>();
  if (!stary) return 'kvota';
  return stary.otisk === z.otisk ? 'duplicita' : 'kolize';
}

/** Stav zálohy pro ranní souhrn: co ještě není v R2. */
export async function stavZalohy(env: { ZALOHA?: D1Database }) {
  if (!env.ZALOHA) return null;
  try {
    const { results } = await env.ZALOHA.prepare("SELECT web, id, den, stav, pokusy, chyba FROM zaloha WHERE stav IN ('ceka', 'odlozeno') ORDER BY rowid LIMIT 50").all<{
      web: string; id: string; den: string; stav: string; pokusy: number; chyba: string | null;
    }>();
    return results;
  } catch {
    return [{ web: '-', id: '-', den: '-', stav: 'chyba', pokusy: 0, chyba: 'D1 nedostupná' }];
  }
}
