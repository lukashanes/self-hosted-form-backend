import type { Soubory } from '../soubory/rozhrani';
import { sLhutou } from '../jadro/cas';
export class NesouhlasiWeb extends Error {}
export class NesouhlasiUUID extends NesouhlasiWeb {}

const overene = new WeakMap<D1Database, { web: string; bucket: R2Bucket; do: number }>();
export function zapomenOvereni(db: D1Database) { overene.delete(db); }

export async function overDvojici(db: D1Database, bucket: R2Bucket, web: string) {
  const r = overene.get(db);
  if (r?.web === web && r.bucket === bucket && r.do > Date.now()) return;
  overene.delete(db);
  await sLhutou(totoznost(db, web, znackaR2(bucket, web)));
  overene.set(db, { web, bucket, do: Date.now() + 30_000 });
}

interface Znacka {
  cti(): Promise<string | null>;
  zaloz(uuid: string): Promise<boolean>;
}

export function znackaR2(bucket: Soubory, web: string): Znacka {
  const klic = 'totoznost/' + web;
  return {
    async cti() {
      const o = await bucket.get(klic);
      return o ? new TextDecoder().decode(await o.arrayBuffer()) : null;
    },
    async zaloz(uuid) {
      return !!await bucket.put(klic, uuid, { onlyIf: { etagDoesNotMatch: '*' } });
    },
  };
}

// Rozpracované založení po pádu vyžaduje kontrolu správce. Cizí UUID nikdy nepřebíráme.
export async function totoznost(db: D1Database, web: string, znacka: Znacka, zalozit = true) {
  const radek = () => db.prepare('SELECT web, uuid FROM totoznost WHERE jedina = 1').bind()
    .first<{ web: string; uuid: string }>();
  let r = await radek();
  if (r && r.web !== web) throw new NesouhlasiWeb();
  let uuid = await znacka.cti();
  if (!r && uuid !== null) r = await radek();
  if (!r && uuid === null) {
    const prazdna = ['podani', 'prilohy', 'ukoly', 'udalosti', 'denni_limity', 'upozorneni', 'podpisy']
      .map(t => 'NOT EXISTS (SELECT 1 FROM ' + t + ')').join(' AND ');
    if (!zalozit) {
      if (await db.prepare('SELECT 1 WHERE ' + prazdna).bind().first()) return;
      throw new NesouhlasiWeb();
    }
    const nova = crypto.randomUUID();
    await db.prepare('INSERT OR IGNORE INTO totoznost SELECT 1, ?, ? WHERE ' + prazdna)
      .bind(web, nova).run();
    r = await radek();
    if (r?.web === web && await znacka.zaloz(r.uuid)) return;
    uuid = await znacka.cti();
  }
  if (r && r.web !== web) throw new NesouhlasiWeb();
  if (!r || !r.uuid || r.uuid !== uuid) throw new NesouhlasiUUID();
}
