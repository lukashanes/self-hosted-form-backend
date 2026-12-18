import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { den, nasledujici, pulnoc } from '../jadro/cas';
import { limity } from '../jadro/limity';
import type { Ukol } from '../jadro/podani';
import { otiskAdresy, pripravPotvrzeni } from '../jadro/potvrzeni';
import { vyber, type Odmitnuty } from '../jadro/prilohy';
import type { Podani, Site } from '../jadro/typy';
import { nouzovaKopie, obnovKopie } from '../soubory/nouzova';
import { ulozPrilohy } from '../soubory/r2';
import type { Soubory } from '../soubory/rozhrani';
import { pokus, uklidSirotky } from '../soubory/sirotci';
import { vypis } from './limity-r2';
import { NedostupnaDatabaze, type Databaze, type Prijem, type Souhrn, type Vysledek } from './rozhrani';
import { NesouhlasiWeb, znackaR2 } from './totoznost';
import { fronta, snimek, transakce } from './ukoly-postgres';

const DEN = 86_400_000;

export async function migrace(db: Pool, soubory: Soubory, web: string) {
  const sql = await readFile('migrations-postgres/0001_podani.sql', 'utf8');
  await transakce(db, async c => {
    await c.query('SELECT pg_advisory_xact_lock(50701)');
    await c.query('CREATE TABLE IF NOT EXISTS migrace (verze integer PRIMARY KEY)');
    if (!(await c.query('SELECT 1 FROM migrace WHERE verze = 1')).rowCount) {
      await c.query(sql);
      await c.query('INSERT INTO migrace VALUES (1)');
    }
    const znacka = znackaR2(soubory, web);
    const r = (await c.query('SELECT web, uuid FROM totoznost')).rows[0];
    const uuid = await znacka.cti();
    if (r && r.web === web && r.uuid === uuid) return;
    if (r || uuid !== null || (await c.query('SELECT 1 FROM podani LIMIT 1')).rowCount) throw new NesouhlasiWeb();
    const nova = crypto.randomUUID();
    await c.query('INSERT INTO totoznost VALUES (1, $1, $2)', [web, nova]);
    if (!await znacka.zaloz(nova)) throw new NesouhlasiWeb();
  });
}

export async function overTotoznost(db: Pool | PoolClient, soubory: Soubory, web: string) {
  const r = (await db.query('SELECT web, uuid FROM totoznost')).rows[0];
  if (r?.web !== web || !r.uuid || r.uuid !== await znackaR2(soubory, web).cti()) throw new NesouhlasiWeb();
}

export function postgres(db: Pool, soubory: Soubory, site: Site, hodiny?: () => number): Databaze {
  const now = hodiny ?? Date.now;
  const l = limity(site);
  const web = site.id;

  async function prijmi(v: Prijem): Promise<Vysledek> {
    const p = v.podani;
    if (p.web !== web) throw new NesouhlasiWeb();
    const dnes = den(Date.parse(p.prijato_utc));
    let stav;
    try {
      stav = (await db.query(`SELECT web, EXISTS(SELECT 1 FROM podani WHERE id=$1) AS existuje,
        (SELECT pocet FROM denni_limity WHERE den=$2 AND druh='podani') AS celkem,
        (SELECT pocet FROM denni_limity WHERE den=$2 AND druh='prilohy') AS soubory FROM totoznost`, [p.id, dnes])).rows[0];
    } catch {
      return nouzovaKopie(soubory, v, l, await v.otisk());
    }
    if (stav?.web !== web) throw new NesouhlasiWeb();
    if (!stav.existuje && p.stav === 'neovereno' && stav.celkem >= l.podani) {
      await db.query("INSERT INTO upozorneni (den,druh,dalsi_pokus) VALUES ($1,'kvota',0) ON CONFLICT DO NOTHING", [dnes]).catch(() => {});
      return { druh: 'kvota' };
    }
    const otisk = await v.otisk(), zapis = crypto.randomUUID();
    const { prijate, odmitnute } = await vyber(v.form, v.soubory, p.stav, stav.soubory ?? 0, l.prilohy);
    const ulozene = await ulozPrilohy(soubory, p, dnes, prijate, odmitnute, zapis + '/');
    const prilohy = ulozene.prilohy ?? [];
    const nadLimit = prilohy.length && p.stav === 'neovereno'
      ? (await vyber(v.form, v.soubory, p.stav, l.prilohy, l.prilohy)).odmitnute : [];
    let r;
    try {
      r = await zapisPodani(v, ulozene, otisk, zapis, prijate.map(f => f.otisk), nadLimit);
    } catch (e) {
      if (e instanceof NesouhlasiWeb) throw e;
      // COMMIT mohl uspět i bez odpovědi. O souborech rozhodne až obnova.
      return nouzovaKopie(soubory, v, l, otisk, prilohy.length ? zapis : '');
    }
    const pouzite = 'podani' in r ? r.podani.prilohy : [];
    const navic = prilohy.filter(f => !pouzite?.some(x => x.klic === f.klic));
    if (navic.length) await soubory.delete(navic.map(f => f.klic)).catch(() => console.warn('uklid-priloh'));
    return r;
  }

  async function zapisPodani(v: Prijem, p: Podani, otisk: string, zapis: string, otisky: string[], nadLimit: Odmitnuty[]): Promise<Vysledek> {
    const { id, stav } = p, cas = Date.parse(p.prijato_utc), dnes = den(cas);
    const neovereno = stav === 'neovereno', nouzova = p.cesta === 'zaloha';
    const potvrzeni = v.ukoly.includes('potvrzeni') && pripravPotvrzeni(site, v.form, p);
    const adresa = potvrzeni && 'adresa-' + await otiskAdresy(potvrzeni.adresa);
    return transakce<Vysledek>(db, async c => {
      // Krátký zámek jediného řádku webu pokrývá ID přes půlnoc i všechny denní rezervace.
      if (!(await c.query('SELECT 1 FROM totoznost WHERE web=$1 FOR UPDATE', [web])).rowCount) throw new NesouhlasiWeb();
      const stare = (await c.query('SELECT * FROM podani WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (stare && stare.otisk !== otisk) return { druh: 'kolize' };
      if (stare && (neovereno || stare.stav !== 'neovereno' || stare.zdroj === 'import'))
        return { druh: 'duplicita', odmitnute: stare.odmitnute };

      const limity = new Map<string, number>((await c.query('SELECT druh,pocet FROM denni_limity WHERE den=$1', [dnes]))
        .rows.map(r => [r.druh, r.pocet]));
      const pocet = (k: string) => limity.get(k) ?? 0;
      const zapocti = (k: string) => c.query(`INSERT INTO denni_limity VALUES ($1,$2,1)
        ON CONFLICT (den,druh) DO UPDATE SET pocet=denni_limity.pocet+1`, [dnes, k]);
      const hlas = (k: string) => c.query('INSERT INTO upozorneni (den,druh,dalsi_pokus) VALUES ($1,$2,0) ON CONFLICT DO NOTHING', [dnes, k]);
      const udalost = (co: string) => c.query('INSERT INTO udalosti VALUES ($1,$2,$3)', [id, cas, co]);
      if (!stare && neovereno && !nouzova && pocet('podani') >= l.podani) {
        await hlas('kvota');
        return { druh: 'kvota' };
      }
      const drive = stare && (await c.query('SELECT 1 FROM prilohy WHERE podani_id=$1', [id])).rowCount;
      const plno = neovereno && p.prilohy?.length && pocet('prilohy') >= l.prilohy;
      const odmitnute = drive ? stare.odmitnute : plno ? nadLimit : p.odmitnute ?? [];
      if (stare) {
        await c.query(`UPDATE podani SET stav='overeno',turnstile=$2,zdroj='zive',povyseno=1,zapis=$3,odmitnute=$4 WHERE id=$1`,
          [id, p.turnstile, zapis, JSON.stringify(odmitnute)]);
      } else {
        await c.query(`INSERT INTO podani (id,formular,prijato,stav,pole,stranka,otisk,zdroj,smazat_po,turnstile,past,zapis,odmitnute)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [id, p.formular, cas, stav, JSON.stringify(p.pole), p.stranka,
          otisk, nouzova ? 'nouzova' : 'zive', cas + 1095 * DEN, p.turnstile, Number(!!p.past), zapis, JSON.stringify(odmitnute)]);
        await zapocti('podani');
      }
      if (!drive && !plno && p.prilohy?.length) {
        for (const [i, f] of p.prilohy.entries()) await c.query('INSERT INTO prilohy VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [id, i, f.pole, f.nazev, f.typ, f.bajtu, otisky[i], f.klic]);
        if (neovereno) await zapocti('prilohy');
      }
      const ukoly: Ukol[] = [];
      async function ukol(druh: Ukol, meze: [string, number][]) {
        if (meze.some(([k, max]) => pocet(k) >= max)) return;
        const znovu = druh === 'tym' && !neovereno && (drive || p.prilohy?.length);
        const r = await c.query(`INSERT INTO ukoly (podani_id,druh,vytvoreno,dalsi_pokus,zapis) VALUES ($1,$2,$3,$3,$4)
          ON CONFLICT (podani_id,druh) DO UPDATE SET stav='ceka',pokusy=0,vytvoreno=$3,dalsi_pokus=$3,zapis=$4,zabrano=NULL,chyba=NULL
          WHERE $5::boolean AND (ukoly.stav='hotovo' OR ukoly.zabrano IS NOT NULL)`, [id, druh, cas, zapis, !!znovu]);
        if (!r.rowCount) return;
        ukoly.push(druh);
        for (const [k] of meze) await zapocti(k);
      }
      if (v.ukoly.includes('tym')) {
        await ukol('tym', neovereno ? [['tym', l.emaily], ['neovereno', l.neoverene]] : [['tym', l.emaily]]);
        if (!(await c.query("SELECT 1 FROM ukoly WHERE podani_id=$1 AND druh='tym'", [id])).rowCount) {
          await hlas('limit');
          await udalost('limit-tym');
        }
      }
      if (adresa) {
        await ukol('potvrzeni', [['potvrzeni', l.potvrzeni], [adresa, l.naAdresu]]);
        if (pocet('potvrzeni') >= l.potvrzeni) await hlas('potvrzeni');
      }
      if (v.ukoly.includes('tabulka') && site.tabulka) await ukol('tabulka', [['tabulka', l.tabulka]]);
      await udalost(stare ? 'povyseno' : 'prijato');
      if (!nouzova && p.odmitnute?.some(x => x.duvod === 'uloziste')) await udalost('chyba-prilohy');
      return { druh: stare ? 'povyseno' : 'nove', podani: (await snimek(c, web, id)).podani, ukoly, odmitnute };
    });
  }

  async function souhrn(d: string) {
    return (await db.query<Souhrn>(`SELECT count(*)::int prijato, (count(*) FILTER (WHERE stav='neovereno'))::int neovereno,
      (count(*) FILTER (WHERE zdroj='nouzova'))::int obnoveno,
      (count(*) FILTER (WHERE EXISTS (SELECT 1 FROM udalosti WHERE podani_id=p.id AND co='limit-tym')
        AND NOT EXISTS (SELECT 1 FROM ukoly WHERE podani_id=p.id AND druh='tym')))::int AS "limit",
      (SELECT count(*)::int FROM ukoly WHERE stav='ceka') ceka,
      (SELECT count(*)::int FROM ukoly WHERE stav='odlozeno') odlozeno
      FROM podani p WHERE prijato >= $1 AND prijato < $2`, [pulnoc(d), pulnoc(nasledujici(d))])).rows[0];
  }

  async function overZapis() {
    await transakce(db, async c => {
      const id = 'zkouska-' + crypto.randomUUID();
      await c.query(`INSERT INTO podani (id,formular,prijato,stav,pole,stranka,otisk,zdroj,smazat_po,turnstile,zapis)
        VALUES ($1,'',0,'neovereno','{}','','','nouzova',0,'','')`, [id]);
      await c.query("INSERT INTO denni_limity VALUES ($1,'podani',1)", [id]);
      await c.query("INSERT INTO ukoly (podani_id,druh,vytvoreno,dalsi_pokus,zapis) VALUES ($1,'tym',0,0,'')", [id]);
      await c.query("INSERT INTO udalosti VALUES ($1,0,'prijato')", [id]);
      await c.query('DELETE FROM denni_limity WHERE den=$1', [id]);
      await c.query('DELETE FROM podani WHERE id=$1', [id]);
    }).catch(() => { throw new NedostupnaDatabaze(); });
  }

  async function obnov(tabulka = !!site.tabulka) {
    await obnovKopie(soubory, tabulka ? site : { ...site, tabulka: undefined }, now(), overZapis, async (v, otisk, zapis) => {
      const r = await zapisPodani(v, v.podani, otisk, crypto.randomUUID(), [], []);
      if (zapis && /^[a-f0-9-]{36}$/.test(zapis)) {
        const { id, prijato_utc } = v.podani;
        try {
          const prefix = `prilohy/${web}/${den(Date.parse(prijato_utc))}/${id}/${zapis}/`;
          const objekty = await vypis(soubory, prefix);
          const { rows } = await db.query('SELECT klic FROM prilohy WHERE podani_id=$1', [id]);
          await soubory.delete(objekty.filter(o => !rows.some(f => f.klic === o.key)).map(o => o.key));
        } catch { return; }
      }
      return r;
    });
  }

  async function uklid(c: PoolClient, cas: number) {
    const { rows } = await c.query(`SELECT id FROM podani WHERE smazat_po <= $1 AND zdroj <> 'import'
      ORDER BY smazat_po LIMIT 100 FOR UPDATE SKIP LOCKED`, [cas]);
    const ids = rows.map(r => r.id);
    await c.query('INSERT INTO ke_smazani SELECT klic FROM prilohy WHERE podani_id=ANY($1::text[]) ON CONFLICT DO NOTHING', [ids]);
    await c.query('DELETE FROM podani WHERE id=ANY($1::text[])', [ids]);
    const doDne = den(cas - 90 * DEN);
    await c.query('DELETE FROM denni_limity WHERE den < $1', [doDne]);
    await c.query('DELETE FROM upozorneni WHERE den < $1', [doDne]);
    await c.query('DELETE FROM podpisy WHERE vyprsi < $1', [cas]);
  }

  async function uklidSoubory(c: PoolClient, cas: number) {
    const davka = await c.query<{ klic: string }>('SELECT klic FROM ke_smazani ORDER BY klic LIMIT 1000 FOR UPDATE SKIP LOCKED');
    const klice = davka.rows.map(r => r.klic);
    if (klice.some(k => !pokus.test(k) || !k.startsWith('prilohy/' + web + '/'))) throw Error('cizi-priloha');
    if (klice.length) {
      await soubory.delete(klice);
      await c.query('DELETE FROM ke_smazani WHERE klic=ANY($1::text[])', [klice]);
    }
    await uklidSirotky(soubory, web, cas, overZapis, async kandidati => {
      const { rows } = await c.query(`SELECT klic FROM json_to_recordset($1::json) AS o(klic text, id text, "poObnove" boolean)
        WHERE NOT EXISTS (SELECT 1 FROM prilohy f WHERE f.klic=o.klic)
        AND ("poObnove" OR EXISTS (SELECT 1 FROM podani p WHERE p.id=o.id))`, [JSON.stringify(kandidati)]);
      return new Set(rows.map(r => r.klic));
    });
  }

  // Během snímku databáze a příloh nesmí zmizet soubor, na který snímek odkazuje.
  const udrzba = (prace: (c: PoolClient) => Promise<void>) => transakce(db, async c => {
    if (!(await c.query('SELECT pg_try_advisory_xact_lock_shared(50702) AS volno')).rows[0].volno) return;
    await overTotoznost(c, soubory, web);
    await prace(c);
  });
  const ukoly = fronta(db, web);
  return {
    prijmi, souhrn, upozorneni: ukoly.upozorneni, obnov: t => udrzba(() => obnov(t)),
    odbav: (cas, proved, id, zdroj = hodiny ?? (() => cas)) => ukoly.odbav(cas, proved, id, zdroj),
    async uklid(cas) {
      await udrzba(c => uklid(c, cas));
      await udrzba(c => uklidSoubory(c, cas));
    },
  };
}
