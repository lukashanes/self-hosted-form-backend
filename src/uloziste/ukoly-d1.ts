import { casDavky, den, sLhutou } from '../jadro/cas';
import type { Ukol } from '../jadro/podani';
import type { PrilohaZaznam } from '../jadro/prilohy';
import type { Proved, Upozorni } from './rozhrani';
import { opakuj } from './opakovani';
import { zaznam, type Radek } from './zaznam-d1';

const ZABRANI = 3 * 60_000;
const PRODLEVY = [10, 20, 40, 80, 180, 360, 720, 1440];
const MAX_POKUSU = PRODLEVY.length + 1;

export async function odbav(db: D1Database, web: string, now: number, proved: Proved, id?: string, hodiny = Date.now) {
  const ted = casDavky(now, hodiny);
  // Po pádu při posledním pokusu už nikdo nezapíše výsledek.
  if (!id) await sLhutou(db.prepare(`UPDATE ukoly SET stav = 'odlozeno', chyba = 'chyba-' || druh, zabrano = NULL
    WHERE stav = 'ceka' AND dalsi_pokus <= ? AND pokusy >= ?`).bind(now, MAX_POKUSU).run());
  for (let i = 0; i < (id ? 3 : 10); i++) {
    // Zabrání a snímek podání jsou nedělitelné i při souběžném povýšení.
    const kdo = crypto.randomUUID();
    now = ted();
    const [ukol, podani, prilohy] = await sLhutou(db.batch([
      db.prepare(`UPDATE ukoly SET zabrano = ?, dalsi_pokus = ?, pokusy = pokusy + 1 WHERE rowid = (
        SELECT u.rowid FROM ukoly u JOIN podani p ON p.id = u.podani_id
        WHERE u.stav = 'ceka' AND u.dalsi_pokus <= ? AND p.smazat_po > ? AND u.pokusy < ?
          AND (? IS NULL OR (u.podani_id = ? AND u.pokusy = 0 AND u.zabrano IS NULL))
        ORDER BY u.dalsi_pokus, u.vytvoreno, u.rowid LIMIT 1)
        RETURNING druh, pokusy`).bind(kdo, now + ZABRANI, now, now, MAX_POKUSU, id ?? null, id ?? null),
      db.prepare('SELECT p.* FROM podani p JOIN ukoly u ON u.podani_id = p.id WHERE u.zabrano = ?').bind(kdo),
      db.prepare(`SELECT pole, nazev, typ, bajtu, klic FROM prilohy
        WHERE podani_id = (SELECT podani_id FROM ukoly WHERE zabrano = ?) ORDER BY poradi`).bind(kdo),
    ]));
    if (!ukol.results.length) break;
    const { druh, pokusy } = ukol.results[0] as { druh: Ukol; pokusy: number };
    const posledni = pokusy === MAX_POKUSU;
    let ok = false;
    try {
      const p = zaznam(web, podani.results[0] as Radek, prilohy.results as PrilohaZaznam[]);
      ok = await sLhutou(signal => proved(druh, p, posledni, (podani.results[0] as Radek).otisk, signal), 15_000);
    } catch {
      // Text výjimky může obsahovat osobní údaje.
    }
    const stav = ok ? 'hotovo' : posledni ? 'odlozeno' : 'ceka';
    const chyba = ok ? null : 'chyba-' + druh;
    now = ted();
    const dalsi = now + (PRODLEVY[pokusy - 1] || 0) * 60_000;
    // Po vypršení zabrání už starý běh nesmí změnit výsledek nového pokusu.
    // E-mail už mohl odejít. Ztracený výsledek by ho poslal znovu, druhý stejný zápis nic nezmění.
    await opakuj(web, () => sLhutou(db.batch([
      db.prepare('INSERT INTO udalosti SELECT podani_id, ?, ? FROM ukoly WHERE zabrano = ?')
        .bind(now, chyba || 'hotovo-' + druh, kdo),
      db.prepare(`UPDATE ukoly SET stav = ?, dalsi_pokus = ?, chyba = ?, zabrano = NULL
        WHERE zabrano = ?`).bind(stav, dalsi, chyba, kdo),
    ])), undefined, [300, 1000]);
  }
}

export async function upozorneni(db: D1Database, now: number, posli: Upozorni) {
  const dnes = den(now);
  await sLhutou(db.prepare(`INSERT OR IGNORE INTO upozorneni (den, druh, dalsi_pokus)
    SELECT ?, 'odlozeno', 0 WHERE EXISTS (SELECT 1 FROM ukoly WHERE stav = 'odlozeno')`).bind(dnes).run());
  const kdo = crypto.randomUUID();
  const { results } = await sLhutou(db.prepare(`UPDATE upozorneni SET zabrano = ?, dalsi_pokus = ?
    WHERE dalsi_pokus <= ? AND (den = ? OR druh != 'odlozeno')
    RETURNING druh, den, (SELECT count(*) FROM ukoly WHERE stav = 'odlozeno') AS odlozeno`)
    .bind(kdo, now + ZABRANI, now, dnes).all<{ druh: string; den: string; odlozeno: number }>());
  for (const r of results) {
    if (await sLhutou(posli(r.druh, r.den, r.odlozeno), 15_000).catch(() => false)) {
      await sLhutou(db.prepare('UPDATE upozorneni SET dalsi_pokus = NULL, zabrano = NULL WHERE den = ? AND druh = ? AND zabrano = ?')
        .bind(r.den, r.druh, kdo).run());
    }
  }
}
