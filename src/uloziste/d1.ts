// Jedno připojení patří jedinému webu. O souběhu rozhodují výhradně příkazy uvnitř batch().
import { sLhutou, den, nasledujici, pulnoc } from '../jadro/cas';
import type { Ukol } from '../jadro/podani';
import { vyber, type Odmitnuty, type PrilohaZaznam } from '../jadro/prilohy';
import type { Podani, Site } from '../jadro/typy';
import { otiskAdresy, pripravPotvrzeni } from '../jadro/potvrzeni';
import { limity } from '../jadro/limity';
import { uklidSirotky } from '../soubory/sirotci';
import { ulozPrilohy } from '../soubory/r2';
import { vypis } from './limity-r2';
import { NedostupnaDatabaze, type Databaze, type Prijem, type Proved, type Souhrn, type Upozorni, type Vysledek } from './rozhrani';
import { nouzovaKopie, obnovKopie } from '../soubory/nouzova';
import { zaznam, type Radek } from './zaznam-d1';
import { odbav, upozorneni } from './ukoly-d1';
import { NesouhlasiWeb, overDvojici, totoznost, zapomenOvereni, znackaR2 } from './totoznost';

const DEN = 86_400_000;
const pocet = '(SELECT coalesce(sum(pocet), 0) FROM denni_limity WHERE den = ? AND druh = ?)';
const patri = 'EXISTS (SELECT 1 FROM podani WHERE id = ? AND zapis = ?)';

export function d1(db: D1Database, bucket: R2Bucket, site: Site, hodiny?: () => number, kopie?: 'do-r2' | 'jen-d1') {
  const now = hodiny ?? Date.now;
  const l = limity(site);
  const sql = (text: string, ...args: unknown[]) => db.prepare(text).bind(...args);
  const overWeb = () => sLhutou(totoznost(db, site.id, znackaR2(bucket, site.id)));

  async function prijmi(v: Prijem): Promise<Vysledek> {
    const { podani: p } = v;
    if (p.web !== site.id) throw new Error('jiny-web');
    const dnes = den(Date.parse(p.prijato_utc));
    // Rychlé odmítnutí před čtením příloh. Poslední volné místo hlídá až transakce.
    let stav;
    let overeno = false;
    try {
      const limity = () => sLhutou(sql(`SELECT ${pocet} AS celkem, ${pocet} AS soubory,
        EXISTS (SELECT 1 FROM podani WHERE id = ?) AS existuje FROM totoznost WHERE web = ?`, dnes, 'podani', dnes, 'prilohy', p.id, site.id)
        .first<{ celkem: number; soubory: number; existuje: number }>());
      stav = await limity();
      if (!stav) zapomenOvereni(db);
      await overDvojici(db, bucket, site.id);
      overeno = true;
      if (!stav) stav = await limity();
    } catch (e) {
      if (e instanceof NesouhlasiWeb) throw e;
      // Pokud odpověděla správná D1, i při nedostupnosti R2 zachováme text a úkoly.
      if (!stav) return sLhutou(nouzovaKopie(bucket, v, l, await v.otisk(), '', kopie === 'do-r2'));
    }
    if (!stav) throw new Error('chybi-limity');
    if (!stav.existuje && p.stav === 'neovereno' && stav.celkem >= l.podani) {
      await zaradUpozorneni(dnes, 'kvota').catch(() => {});
      return { druh: 'kvota' };
    }
    const otisk = await v.otisk();
    const zapis = crypto.randomUUID();
    const { prijate, odmitnute } = await vyber(v.form, v.soubory, p.stav, stav.soubory, l.prilohy);
    // Každý pokus má své klíče, aby úklid poraženého nesmazal vítězné soubory.
    const ulozene = await ulozPrilohy(overeno ? bucket : undefined, p, dnes, prijate, odmitnute, zapis + '/');
    const prilohy = (ulozene.prilohy || []).map((f, i) => ({ ...f, otisk: prijate[i].otisk }));
    const nadLimit = prilohy.length && p.stav === 'neovereno'
      ? (await vyber(v.form, v.soubory, p.stav, l.prilohy, l.prilohy)).odmitnute : ulozene.odmitnute;
    let vysledek;
    try {
      vysledek = await sLhutou(zapisPodani(v, ulozene, otisk, zapis, prilohy, nadLimit));
    } catch (e) {
      // Při ztrátě odpovědi mohla dávka doběhnout. Soubory nemažeme naslepo.
      const uklidit = prilohy.length && !(e instanceof Error && e.message === 'timeout');
      return sLhutou(nouzovaKopie(bucket, v, l, otisk, uklidit ? zapis : '', kopie === 'do-r2'));
    }
    const pouzite = 'podani' in vysledek ? vysledek.podani.prilohy : [];
    const navic = prilohy.filter(f => !pouzite?.some(x => x.klic === f.klic));
    if (navic.length) await bucket.delete(navic.map(f => f.klic)).catch(() => console.warn('uklid-priloh'));
    return vysledek;
  }

  async function zaradUpozorneni(dnes: string, druh: string) {
    await sql('INSERT OR IGNORE INTO upozorneni (den, druh, dalsi_pokus) VALUES (?, ?, 0)', dnes, druh).run();
  }

  async function zapisPodani(v: Prijem, p: Podani, otisk: string, zapis: string,
    prilohy: (PrilohaZaznam & { otisk: string })[], nadLimit?: Odmitnuty[], cil = kopie): Promise<Vysledek> {
    const { id, stav } = p;
    const cas = Date.parse(p.prijato_utc), dnes = den(cas);
    const nouzova = p.cesta === 'zaloha';
    const neovereno = stav === 'neovereno';
    const potvrzeni = v.ukoly.includes('potvrzeni') && pripravPotvrzeni(site, v.form, p);
    const davka = [
      // Značka zápisu pustí ke změnám dalších tabulek jen vítěze. Povýšení zachová původní čas.
      sql(`INSERT INTO podani (id, formular, prijato, stav, pole, stranka, otisk, zdroj, smazat_po, turnstile, past, zapis, odmitnute)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          CASE WHEN ${pocet} >= ? THEN ? ELSE ? END
        WHERE ? OR ${pocet} < ?
        ON CONFLICT(id) DO UPDATE SET stav = 'overeno', turnstile = excluded.turnstile, zdroj = 'zive',
          povyseno = 1, zapis = excluded.zapis,
          odmitnute = CASE WHEN EXISTS (SELECT 1 FROM prilohy WHERE podani_id = excluded.id)
            THEN podani.odmitnute ELSE excluded.odmitnute END
        WHERE podani.zdroj != 'import' AND podani.otisk = excluded.otisk AND podani.stav = 'neovereno' AND excluded.stav = 'overeno'`,
        id, p.formular, cas, stav, JSON.stringify(p.pole), p.stranka, otisk, nouzova ? 'nouzova' : 'zive',
        cas + 1095 * DEN, p.turnstile, Number(!!p.past), zapis,
        dnes, 'prilohy', l.prilohy, JSON.stringify(nadLimit || p.odmitnute || []), JSON.stringify(p.odmitnute || []),
        Number(!neovereno || nouzova), dnes, 'podani', l.podani),
    ];
    function zapocti(druh: string, podminka: string, ...args: unknown[]) {
      davka.push(sql(`INSERT INTO denni_limity (den, druh, pocet) SELECT ?, ?, 1 WHERE ${podminka}
        ON CONFLICT(den, druh) DO UPDATE SET pocet = pocet + 1`, dnes, druh, ...args));
    }
    const nove = 'EXISTS (SELECT 1 FROM podani WHERE id = ? AND zapis = ? AND povyseno = 0)';
    zapocti('podani', nove, id, zapis);
    if (prilohy.length) {
      davka.push(sql(`INSERT INTO prilohy (podani_id, poradi, pole, nazev, typ, bajtu, otisk, klic)
        SELECT ?, key, json_extract(value,'$.pole'), json_extract(value,'$.nazev'), json_extract(value,'$.typ'),
          json_extract(value,'$.bajtu'), json_extract(value,'$.otisk'), json_extract(value,'$.klic')
        FROM json_each(?) WHERE ${patri} AND (? OR ${pocet} < ?)
          AND NOT EXISTS (SELECT 1 FROM prilohy WHERE podani_id = ?)`,
        id, JSON.stringify(prilohy), id, zapis, Number(!neovereno), dnes, 'prilohy', l.prilohy, id));
      if (neovereno) zapocti('prilohy', `${nove} AND EXISTS (SELECT 1 FROM prilohy WHERE podani_id = ?)`, id, zapis, id);
    }

    function ukol(druh: Ukol, limity: [string, number][]) {
      // Rozpracovaný týmový e-mail mohl odejít bez příloh. Nový pokus dostane vlastní rezervaci.
      const opakovat = druh === 'tym' && !neovereno ? `DO UPDATE SET stav = 'ceka', pokusy = 0,
        vytvoreno = excluded.vytvoreno, dalsi_pokus = excluded.dalsi_pokus, zapis = excluded.zapis, zabrano = NULL, chyba = NULL
        WHERE (ukoly.stav = 'hotovo' OR ukoly.zabrano IS NOT NULL)
          AND EXISTS (SELECT 1 FROM prilohy WHERE podani_id = excluded.podani_id)` : 'DO NOTHING';
      davka.push(sql(`INSERT INTO ukoly (podani_id, druh, vytvoreno, dalsi_pokus, zapis)
        SELECT ?, ?, ?, ?, ? WHERE ${patri} ${limity.map(() => 'AND ' + pocet + ' < ?').join(' ')}
        ON CONFLICT(podani_id, druh) ${opakovat}`,
        id, druh, cas, cas, zapis, id, zapis, ...limity.flatMap(([k, n]) => [dnes, k, n])));
      for (const [k] of limity) zapocti(k, 'EXISTS (SELECT 1 FROM ukoly WHERE podani_id = ? AND druh = ? AND zapis = ?)', id, druh, zapis);
    }
    if (v.ukoly.includes('tym')) ukol('tym', neovereno ? [['tym', l.emaily], ['neovereno', l.neoverene]] : [['tym', l.emaily]]);
    if (potvrzeni) ukol('potvrzeni', [['potvrzeni', l.potvrzeni], ['adresa-' + await otiskAdresy(potvrzeni.adresa), l.naAdresu]]);
    if (v.ukoly.includes('tabulka') && site.tabulka) ukol('tabulka', [['tabulka', l.tabulka]]);

    if (v.ukoly.includes('tym')) {
      const bezEmailu = `${patri} AND NOT EXISTS (SELECT 1 FROM ukoly WHERE podani_id = ? AND druh = 'tym')`;
      davka.push(sql(`INSERT OR IGNORE INTO upozorneni (den, druh, dalsi_pokus)
        SELECT ?, 'limit', 0 WHERE ${bezEmailu}`, dnes, id, zapis, id));
      davka.push(sql(`INSERT INTO udalosti SELECT ?, ?, 'limit-tym' WHERE ${bezEmailu}`, id, cas, id, zapis, id));
    }
    if (potvrzeni) davka.push(sql(`INSERT OR IGNORE INTO upozorneni (den, druh, dalsi_pokus)
      SELECT ?, 'potvrzeni', 0 WHERE ${patri} AND ${pocet} >= ?
      AND NOT EXISTS (SELECT 1 FROM ukoly WHERE podani_id = ? AND druh = 'potvrzeni')`, dnes, id, zapis, dnes, 'potvrzeni', l.potvrzeni, id));
    davka.push(sql(`INSERT INTO udalosti SELECT id, ?, CASE WHEN povyseno THEN 'povyseno' ELSE 'prijato' END
      FROM podani WHERE id = ? AND zapis = ?`, cas, id, zapis));
    if (cil) davka.push(sql('INSERT INTO udalosti SELECT id, ?, ? FROM podani WHERE id = ? AND zapis = ?', cas, cil, id, zapis));
    if (!nouzova && p.odmitnute?.some(x => x.duvod === 'uloziste'))
      davka.push(sql("INSERT INTO udalosti SELECT id, ?, 'chyba-prilohy' FROM podani WHERE id = ? AND zapis = ?", cas, id, zapis));
    const i = davka.length;
    davka.push(sql('SELECT * FROM podani WHERE id = ?', id),
      sql('SELECT pole, nazev, typ, bajtu, klic FROM prilohy WHERE podani_id = ? ORDER BY poradi', id),
      sql('SELECT druh FROM ukoly WHERE podani_id = ? AND zapis = ?', id, zapis));
    const vysledky = await db.batch<Radek | PrilohaZaznam | { druh: Ukol }>(davka);
    const r = vysledky[i].results[0] as Radek | undefined;
    if (!r) {
      await zaradUpozorneni(dnes, 'kvota').catch(() => {});
      return { druh: 'kvota' };
    }
    if (r.otisk !== otisk) return { druh: 'kolize' };
    const odmitnute: Odmitnuty[] = JSON.parse(r.odmitnute);
    if (r.zapis !== zapis) return { druh: 'duplicita', odmitnute };
    const podani = zaznam(site.id, r, vysledky[i + 1].results as PrilohaZaznam[]);
    const ukoly = v.ukoly.filter(k => vysledky[i + 2].results.some(x => 'druh' in x && x.druh === k));
    return { druh: r.povyseno ? 'povyseno' : 'nove', podani, ukoly, odmitnute };
  }

  async function souhrn(d: string) {
    const r = await sql(`SELECT count(*) prijato, count(*) FILTER (WHERE stav = 'neovereno') neovereno,
      count(*) FILTER (WHERE zdroj = 'nouzova') obnoveno,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM udalosti WHERE podani_id = p.id AND co = 'limit-tym')
        AND NOT EXISTS (SELECT 1 FROM ukoly WHERE podani_id = p.id AND druh = 'tym')) AS "limit",
      (SELECT count(*) FROM ukoly WHERE stav = 'ceka') ceka,
      (SELECT count(*) FROM ukoly WHERE stav = 'odlozeno') odlozeno
      FROM podani p WHERE prijato >= ? AND prijato < ?`, pulnoc(d), pulnoc(nasledujici(d))).first<Souhrn>();
    if (!r) throw Error('chybi-souhrn');
    return r;
  }

  async function overZapis() {
    // Samotné čtení neodhalí výpadek zápisů. Zkouška vznikne a zanikne v téže transakci.
    const id = 'zkouska-' + crypto.randomUUID();
    await sLhutou(db.batch([
      sql(`INSERT INTO podani (id, formular, prijato, stav, pole, stranka, otisk, zdroj, smazat_po, turnstile, zapis)
        VALUES (?, '', 0, 'neovereno', '{}', '', '', 'nouzova', 0, '', '')`, id),
      sql("INSERT INTO denni_limity VALUES (?, 'podani', 1)", id),
      sql("INSERT INTO ukoly (podani_id, druh, vytvoreno, dalsi_pokus, zapis) VALUES (?, 'tym', 0, 0, '')", id),
      sql("INSERT INTO udalosti VALUES (?, 0, 'prijato')", id),
      sql('DELETE FROM denni_limity WHERE den = ?', id),
      sql('DELETE FROM podani WHERE id = ?', id),
    ])).catch(() => { throw new NedostupnaDatabaze(); });
  }

  async function obnov(tabulka = !!site.tabulka) {
    await overWeb();
    await obnovKopie(bucket, tabulka ? site : { ...site, tabulka: undefined }, now(), overZapis, async (v, otisk, pokus, doR2) => {
      const r = await sLhutou(zapisPodani(v, v.podani, otisk, crypto.randomUUID(), [], undefined, doR2 ? 'do-r2' : kopie));
      if (!pokus || !/^[a-f0-9-]{36}$/.test(pokus)) return r;
      try {
        const { id, prijato_utc } = v.podani;
        const slozka = `prilohy/${site.id}/${den(Date.parse(prijato_utc))}/${id}/${pokus}/`;
        const soubory = await vypis(bucket, slozka);
        const { results } = await sLhutou(sql('SELECT klic FROM prilohy WHERE podani_id = ?', id).all<{ klic: string }>());
        const navic = soubory.filter(o => !results.some(f => f.klic === o.key));
        if (navic.length) await bucket.delete(navic.map(o => o.key));
      } catch {
        // Zápis už uspěl. Úklid zkusíme příště bez započtení chyby kopie.
        return;
      }
      return r;
    });
  }

  async function uklid(now: number) {
    await overWeb();
    // Po chybě R2 musí v databázi zůstat klíče pro příští běh.
    const { results } = await sql(`SELECT p.id, p.zapis, CASE WHEN p.zdroj != 'import' THEN f.klic END klic FROM
      (SELECT id, zapis, zdroj FROM podani WHERE smazat_po <= ?
        AND NOT EXISTS (SELECT 1 FROM udalosti WHERE podani_id = podani.id AND co = 'do-r2') ORDER BY smazat_po LIMIT 100) p
      LEFT JOIN prilohy f ON f.podani_id = p.id`, now).all<{ id: string; zapis: string; klic: string | null }>();
    const klice = results.flatMap(r => r.klic && r.klic.split('/').length === 6 ? [r.klic] : []);
    for (let i = 0; i < klice.length; i += 1000) await bucket.delete(klice.slice(i, i + 1000));
    const zapsane = Object.fromEntries(results.map(r => [r.id, r.zapis]));
    const doDne = den(now - 90 * DEN);
    await db.batch([
      sql('DELETE FROM podani WHERE (id, zapis) IN (SELECT key, value FROM json_each(?)) AND smazat_po <= ?', JSON.stringify(zapsane), now),
      sql('DELETE FROM denni_limity WHERE den < ?', doDne), sql('DELETE FROM upozorneni WHERE den < ?', doDne),
      sql('DELETE FROM podpisy WHERE vyprsi < ?', now)]);
    await uklidSirotky(bucket, site.id, now, async () => {
      await overWeb();
      await overZapis();
    }, async kandidati => {
      const { results } = await sql(`SELECT json_extract(value, '$.klic') klic FROM json_each(?)
        WHERE NOT EXISTS (SELECT 1 FROM prilohy WHERE klic = json_extract(value, '$.klic'))
        AND (json_extract(value, '$.poObnove') OR EXISTS (SELECT 1 FROM podani WHERE id = json_extract(value, '$.id')))`,
        JSON.stringify(kandidati)).all<{ klic: string }>();
      return new Set(results.map(r => r.klic));
    });
  }

  return {
    prijmi, uklid, obnov, souhrn,
    odbav: (cas: number, proved: Proved, id?: string, zdroj = hodiny ?? (() => cas)) => odbav(db, site.id, cas, proved, id, zdroj),
    upozorneni: (now: number, posli: Upozorni) => upozorneni(db, now, posli),
  } satisfies Databaze;
}
