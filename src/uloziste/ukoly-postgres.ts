import type { Pool, PoolClient } from 'pg';
import { casDavky, den, sLhutou } from '../jadro/cas';
import type { Ukol } from '../jadro/podani';
import type { PrilohaZaznam } from '../jadro/prilohy';
import type { Proved, Upozorni } from './rozhrani';
import { zaznam, type Radek } from './zaznam-d1';

const ZABRANI = 3 * 60_000;
const PRODLEVY = [10, 20, 40, 80, 180, 360, 720, 1440];
const MAX_POKUSU = PRODLEVY.length + 1;

export async function transakce<T>(db: Pool, proved: (c: PoolClient) => Promise<T>) {
  const c = await db.connect();
  let vadne = false;
  const odpojeno = () => { vadne = true; };
  c.on('error', odpojeno);
  try {
    await c.query('BEGIN');
    const r = await proved(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => { vadne = true; });
    throw e;
  } finally { c.off('error', odpojeno); c.release(vadne); }
}

export async function snimek(c: PoolClient, web: string, id: string) {
  const r = (await c.query<Radek>(`SELECT id,formular,stav,prijato::float8 AS prijato,pole::text AS pole,stranka,turnstile,past,
    zdroj,odmitnute::text AS odmitnute,zapis,povyseno,otisk FROM podani WHERE id=$1`, [id])).rows[0];
  const prilohy = await c.query<PrilohaZaznam>('SELECT pole,nazev,typ,bajtu,klic FROM prilohy WHERE podani_id=$1 ORDER BY poradi', [id]);
  return { podani: zaznam(web, r, prilohy.rows), otisk: r.otisk };
}

export function fronta(db: Pool, web: string) {
  async function odbav(now: number, proved: Proved, id?: string, hodiny = Date.now) {
    const ted = casDavky(now, hodiny);
    if (!id) await db.query(`UPDATE ukoly SET stav='odlozeno', chyba='chyba-' || druh, zabrano=NULL
      WHERE stav='ceka' AND dalsi_pokus <= $1 AND pokusy >= $2`, [now, MAX_POKUSU]);
    for (let i = 0; i < (id ? 3 : 10); i++) {
      const kdo = crypto.randomUUID();
      const ukol = await transakce(db, async c => {
        // Zámky chrání i snímek před povýšením. Během odesílání už nedržíme připojení.
        const r = (await c.query<{ podani_id: string; druh: Ukol; pokusy: number }>(`
          SELECT u.podani_id,u.druh,u.pokusy FROM podani p JOIN ukoly u ON u.podani_id=p.id
          WHERE u.stav='ceka' AND u.dalsi_pokus <= $1 AND p.smazat_po > $1 AND u.pokusy < $2
            AND ($3::text IS NULL OR (u.podani_id=$3 AND u.pokusy=0 AND u.zabrano IS NULL))
          ORDER BY u.dalsi_pokus,u.vytvoreno,u.podani_id,u.druh LIMIT 1 FOR UPDATE OF p,u${id ? '' : ' SKIP LOCKED'}`,
          [ted(), MAX_POKUSU, id ?? null])).rows[0];
        if (!r) return;
        await c.query(`UPDATE ukoly SET pokusy=pokusy+1,zabrano=$3,dalsi_pokus=$4 WHERE podani_id=$1 AND druh=$2`,
          [r.podani_id, r.druh, kdo, ted() + ZABRANI]);
        return { ...await snimek(c, web, r.podani_id), druh: r.druh, pokusy: r.pokusy + 1 };
      });
      if (!ukol) break;
      const { druh, podani, otisk, pokusy } = ukol, posledni = pokusy === MAX_POKUSU;
      let ok = false;
      // Až 10 s na čtení příloh a dalších 12 s na SMTP.
      try { ok = await sLhutou(signal => proved(druh, podani, posledni, otisk, signal), 25_000); } catch {}
      now = ted();
      const stav = ok ? 'hotovo' : posledni ? 'odlozeno' : 'ceka';
      const chyba = ok ? null : 'chyba-' + druh;
      // Staré zabrání po vypršení nezmění ani historii.
      await db.query(`WITH zmena AS (
        UPDATE ukoly SET stav=$1,dalsi_pokus=$2,chyba=$3,zabrano=NULL WHERE zabrano=$4 RETURNING podani_id
      ) INSERT INTO udalosti SELECT podani_id,$5,$6 FROM zmena`,
      [stav, now + (PRODLEVY[pokusy - 1] || 0) * 60_000, chyba, kdo, now, chyba || 'hotovo-' + druh]);
    }
  }

  async function upozorneni(now: number, posli: Upozorni) {
    const dnes = den(now), kdo = crypto.randomUUID();
    await db.query(`INSERT INTO upozorneni (den,druh,dalsi_pokus)
      SELECT $1,'odlozeno',0 WHERE EXISTS (SELECT 1 FROM ukoly WHERE stav='odlozeno') ON CONFLICT DO NOTHING`, [dnes]);
    const { rows } = await db.query(`UPDATE upozorneni SET zabrano=$1,dalsi_pokus=$2
      WHERE dalsi_pokus <= $3 AND (den=$4 OR druh <> 'odlozeno')
      RETURNING druh,den,(SELECT count(*)::int FROM ukoly WHERE stav='odlozeno') AS odlozeno`, [kdo, now + ZABRANI, now, dnes]);
    for (const r of rows) {
      if (await sLhutou(posli(r.druh, r.den, r.odlozeno), 15_000).catch(() => false))
        await db.query('UPDATE upozorneni SET dalsi_pokus=NULL,zabrano=NULL WHERE den=$1 AND druh=$2 AND zabrano=$3',
          [r.den, r.druh, kdo]);
    }
  }
  return { odbav, upozorneni };
}
