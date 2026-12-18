import { den } from '../jadro/cas';
import type { Ukol } from '../jadro/podani';
import type { PrilohaZaznam } from '../jadro/prilohy';
import { ChybaPrevodu, obsah, sluc, type Zaznam } from './prevod';
import { zaznam, type Radek } from './zaznam-d1';

export function prenosD1(db: D1Database, web: string) {
  const sql = (text: string, ...args: unknown[]) => db.prepare(text).bind(...args);

  async function nacti(id: string) {
    const [p, f] = await db.batch([
      sql(`SELECT p.*, (SELECT substr(co, 7) FROM udalosti WHERE podani_id = p.id AND co LIKE 'email-%' LIMIT 1) email
        FROM podani p WHERE id = ?`, id),
      sql('SELECT pole, nazev, typ, bajtu, klic, otisk FROM prilohy WHERE podani_id = ? ORDER BY poradi', id),
    ]);
    const r = p.results[0] as (Radek & { email: string }) | undefined;
    if (!r) return;
    const soubory = f.results as (PrilohaZaznam & { otisk: string })[];
    const podani = zaznam(web, r, soubory.map(({ otisk, ...f }) => f));
    return { podani, otisk: r.otisk, otisky: soubory.map(x => x.otisk), email: r.email ?? 'ne', zapis: r.zapis, zdroj: r.zdroj };
  }

  async function* seznam() {
    let za = '';
    for (;;) {
      const { results } = await sql('SELECT id FROM podani WHERE id > ? ORDER BY id LIMIT 100', za).all<{ id: string }>();
      for (const { id } of results) {
        za = id;
        yield id;
      }
      if (results.length < 100) break;
    }
  }

  // Zápis i přílohy patří jen vítězi INSERT. Nezakládáme žádný úkol, ani pro staré „ceka“.
  async function vloz(r: Zaznam) {
    const { podani: p, otisk, otisky, email } = r;
    if (p.web !== web) throw new ChybaPrevodu('jiny-web');
    const cas = Date.parse(p.prijato_utc), dnes = den(cas);
    const zapis = (p.cesta ? 'zaloha-' : '') + crypto.randomUUID();
    const patri = 'EXISTS (SELECT 1 FROM podani WHERE id = ? AND zapis = ?)';
    const davka = [sql(`INSERT INTO podani (id, formular, prijato, stav, pole, stranka, otisk, zdroj, smazat_po,
      turnstile, past, odmitnute, zapis) VALUES (?, ?, ?, ?, ?, ?, ?, 'import', ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`, p.id, p.formular, cas, p.stav, JSON.stringify(p.pole), p.stranka, otisk,
      cas + 1095 * 86_400_000, p.turnstile, Number(!!p.past), JSON.stringify(p.odmitnute ?? []), zapis)];
    const prilohy = (verze: string, data: Zaznam) => (data.podani.prilohy ?? []).map((f, i) =>
      sql(`INSERT INTO prilohy (podani_id, poradi, pole, nazev, typ, bajtu, otisk, klic)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${patri}`, p.id, i, f.pole, f.nazev, f.typ, f.bajtu, data.otisky[i], f.klic, p.id, verze));
    davka.push(...prilohy(zapis, r));
    const udalost = (co: string) => davka.push(sql(`INSERT INTO udalosti SELECT ?, ?, ? WHERE ${patri}`, p.id, cas, co, p.id, zapis));
    udalost('email-' + email);
    if (email === 'limit') udalost('limit-tym');
    const limity = ['podani'];
    if (email === 'ano' || email === 'ceka') {
      limity.push('tym');
      if (p.stav === 'neovereno') limity.push('neovereno');
    }
    if (p.stav === 'neovereno' && otisky.length) limity.push('prilohy');
    for (const druh of limity) davka.push(sql(`INSERT INTO denni_limity SELECT ?, ?, 1 WHERE ${patri}
      ON CONFLICT(den, druh) DO UPDATE SET pocet = pocet + 1`, dnes, druh, p.id, zapis));
    davka.push(sql('SELECT zapis FROM podani WHERE id = ?', p.id));
    const vysledky = await db.batch<{ zapis: string }>(davka);
    if (vysledky.at(-1)?.results[0]?.zapis === zapis) return 'vlozeno';
    const stary = await nacti(p.id);
    if (!stary || stary.otisk !== otisk) throw new ChybaPrevodu('kolize-id');
    const spolu = sluc(stary, r), s = spolu.podani;
    if (await obsah(stary) === await obsah(spolu)) return 'shoda';
    const verze = (s.cesta ? 'zaloha-' : '') + crypto.randomUUID();
    const prijato = Date.parse(s.prijato_utc);
    const povyseni = stary.podani.stav === 'neovereno' && s.stav === 'overeno';
    // Jen změna obsahu. Úkoly, rezervace a historie odeslání zůstávají beze změny.
    const [zmena] = await db.batch([
      sql(`UPDATE podani SET zapis = ?, prijato = ?, smazat_po = ?, stav = ?, turnstile = ?, odmitnute = ?,
        stranka = ?, past = ?, zdroj = CASE WHEN zdroj = 'nouzova' AND ? THEN 'zive' ELSE zdroj END,
        povyseno = max(povyseno, ?) WHERE id = ? AND zapis = ? AND otisk = ? RETURNING id`,
        verze, prijato, prijato + 1095 * 86_400_000, s.stav, s.turnstile, JSON.stringify(s.odmitnute ?? []),
        s.stranka, Number(!!s.past), Number(!s.cesta),
        Number(povyseni), p.id, stary.zapis, otisk),
      sql(`DELETE FROM prilohy WHERE podani_id = ? AND ${patri}`, p.id, p.id, verze),
      ...prilohy(verze, spolu),
    ]);
    if (!zmena.results.length) throw new ChybaPrevodu('soubeh');
    return 'shoda';
  }

  async function prehraj(id: string, druh: Ukol, zapsat: boolean) {
    const podminka = `podani_id = ? AND druh = ? AND stav IN ('hotovo','odlozeno') AND zabrano IS NULL
      AND EXISTS (SELECT 1 FROM podani WHERE id = podani_id AND zdroj != 'import')`;
    if (!zapsat) return !!await sql('SELECT 1 FROM ukoly WHERE ' + podminka, id, druh).first();
    const r = await sql(`UPDATE ukoly SET stav = 'ceka', pokusy = 0, dalsi_pokus = 0, chyba = NULL,
      zapis = ? WHERE ${podminka}`, crypto.randomUUID(), id, druh).run();
    return r.meta.changes === 1;
  }
  return { nacti, seznam, vloz, prehraj };
}
