import { describe, expect, it } from 'vitest';
import { prahaCas } from '../src/jadro/cas';
import { vstupSouboru } from '../src/jadro/prilohy';
import type { Site } from '../src/jadro/typy';
import type { Databaze, Prijem } from '../src/uloziste/rozhrani';

export const web: Site = {
  id: 'test', title: 'TEST-web', hosts: ['example.com'], turnstile: 'TEST',
  team: 'tym@example.com', from: 'test@example.com', tabulka: { klic: 'TEST' },
  potvrzeni: {
    kontakt: { email: 'tym@example.com', telefon: '+420 000 000 000' },
    formulare: { kontakt: { predmet: 'TEST-potvrzení', nadpis: 'TEST-nadpis', odstavce: ['TEST-odstavec'] } },
  },
  forms: { kontakt: {
    title: 'TEST-kontakt', fields: {
      email: { type: 'email', max: 254, required: true }, message: { type: 'text', max: 500, required: true },
    }, files: { pole: ['soubor'], max: 2, mb: 1 },
  } },
};

export const ted = Date.parse('2026-12-16T22:59:59Z');
export function vstup(stav: 'overeno' | 'neovereno' = 'overeno', cas = ted, soubor = false): Prijem {
  const id = crypto.randomUUID();
  return {
    form: web.forms.kontakt, ukoly: ['tym', 'potvrzeni', 'tabulka'],
    soubory: soubor ? [vstupSouboru('soubor', new File(['%PDF-TEST'], 'TEST-soubor.pdf'))] : [],
    otisk: async () => 'TEST-' + id,
    podani: {
      id, web: web.id, formular: 'kontakt', stav, turnstile: stav, prijato_utc: new Date(cas).toISOString(),
      prijato_praha: prahaCas(cas), stranka: 'https://example.com/TEST', pole: { email: 'test@example.com', message: 'TEST-text' },
    },
  };
}

interface Zkouska {
  db: Databaze;
  pocetPriloh(): number;
  pocetKopii(stav: 'ceka' | 'vadne'): number;
  chybaPriloh(chyba: boolean): void;
  vadnaKopie(): Promise<void>;
  obsadMista(stav: string, n: number): Promise<void>;
  vypadek: (kdy: 'pred' | 'behem' | 'konec') => Promise<void>;
  nastav: (druh: string, pocet: number) => Promise<void>;
  pocty: () => Promise<number[]>; // podání, přílohy, úkoly, limity, události
  pocet: (druh: string) => Promise<number>;
}

// Další databáze dodá jen vlastní přípravu, poruchy a kontrolní čtení.
export function zkouskyDatabaze(nazev: string, vytvor: (site?: Site) => Promise<Zkouska>) {
  describe(nazev, () => {
    it('databáze vrací všechna odmítnutí včetně dlouhých názvů i při opakování', async () => {
      const t = await vytvor(), a = vstup();
      a.soubory = Array.from({ length: 7 }, (_, i) => vstupSouboru('soubor', new File(['TEST'], i + 'ř'.repeat(40) + '.pdf')));
      const odmitnute = a.soubory.map(v => ({ nazev: v.soubor.name, duvod: 'typ' }));
      for (const druh of ['nove', 'duplicita']) expect(await t.db.prijmi(a)).toMatchObject({ druh, odmitnute });
    });

    it('vlastní limity webu platí i v transakci a při výpadku', async () => {
      const t = await vytvor({ ...web, limity: {
        podani: 4, emaily: 3, neoverene: 1, potvrzeni: 1, naAdresu: 1, tabulka: 1, prilohy: 1, zalohaNeoverene: 1,
      } });
      for (let i = 0; i < 2; i++) expect((await t.db.prijmi(vstup('neovereno', ted, true))).druh).toBe('nove');
      expect(await t.pocet('prilohy')).toBe(1);
      expect(await t.pocet('neovereno')).toBe(1);
      for (let i = 0; i < 3; i++) expect((await t.db.prijmi(vstup())).druh).toBe('nove');
      expect(await t.pocet('tym')).toBe(3);
      expect(await t.pocet('potvrzeni')).toBe(1);
      expect(await t.pocet('tabulka')).toBe(1);
      expect((await t.db.prijmi(vstup('neovereno'))).druh).toBe('kvota');
      await t.vypadek('pred');
      expect((await t.db.prijmi(vstup('neovereno'))).druh).toBe('nove');
      expect((await t.db.prijmi(vstup('neovereno'))).druh).toBe('kvota');
    });

    it('souběžné povýšení čekajícího podání nepřidá rezervaci týmu ani druhou Tabulku', async () => {
      const t = await vytvor(), a = vstup('neovereno', ted, true);
      await t.db.prijmi(a);
      const b = { ...a, podani: { ...a.podani, stav: 'overeno' as const, turnstile: 'overeno' } };
      await Promise.all([a, b, b].map(v => t.db.prijmi(v)));
      const odeslano: string[] = [];
      await t.db.odbav(ted, async (druh, p) => {
        odeslano.push(druh + '-' + p.stav + '-' + p.prilohy?.length);
        return true;
      });
      expect(odeslano.sort()).toEqual(['potvrzeni-overeno-1', 'tabulka-overeno-1', 'tym-overeno-1']);
      expect(await t.pocet('tym')).toBe(1);
      expect(await t.pocet('tabulka')).toBe(1);
      expect(t.pocetPriloh()).toBe(1);
    });

    it('limit pošty a kvóta sdílejí jedno denní upozornění, neúspěšné se zopakuje', async () => {
      const t = await vytvor();
      await t.nastav('tym', 200);
      await t.nastav('podani', 999);
      expect((await t.db.prijmi(vstup())).druh).toBe('nove');
      expect((await t.db.prijmi(vstup('neovereno'))).druh).toBe('kvota');
      const pokusy: string[] = [];
      const hlas = async (druh: string) => { pokusy.push(druh); return pokusy.length > 1; };
      const cas = ted - 600_000;
      await t.db.upozorneni(cas, hlas);
      await t.db.upozorneni(cas, hlas);
      await t.db.upozorneni(ted, hlas);
      expect(pokusy).toEqual(['limit', 'limit']);
    });

    it('ani výpadek při obnově neztratí kopii ani ji neodloží jako vadnou', async () => {
      const t = await vytvor();
      await t.vypadek('pred');
      await t.db.prijmi(vstup());
      await expect(t.db.obnov()).rejects.toThrow();
      expect(t.pocetKopii('ceka')).toBe(1);
      expect(t.pocetKopii('vadne')).toBe(0);
      await t.vypadek('konec');
      await t.db.obnov();
      expect((await t.pocty()).slice(0, 3)).toEqual([1, 0, 2]);
    });

    it.each([['overeno', 1000], ['neovereno', 200]] as const)('nouzová kvóta %s platí i při souběhu a uvolní se po obnově', async (stav, max) => {
      const t = await vytvor();
      await t.vypadek('pred');
      await t.obsadMista(stav, max - 1);
      const a = vstup(stav), b = vstup(stav);
      const r = await Promise.all([a, b].map(v => t.db.prijmi(v)));
      expect(r.map(x => x.druh).sort()).toEqual(['kvota', 'nove']);
      const prvni = r[0].druh === 'nove' ? a : b;
      expect((await t.db.prijmi(prvni)).druh).toBe('duplicita');
      expect((await t.db.prijmi({ ...prvni, otisk: async () => 'TEST-kolize' })).druh).toBe('kolize');
      await t.vypadek('konec');
      await t.db.obnov();
      await t.vypadek('pred');
      expect((await t.db.prijmi(vstup(stav))).druh).toBe('nove');
    });

    it('obnova stránkuje, přeskočí vadnou kopii a po ztracené odpovědi neduplikuje živé podání', async () => {
      const t = await vytvor(), a = vstup();
      await t.vypadek('pred');
      for (const v of [a, vstup(), vstup()]) await t.db.prijmi(v);
      await t.vadnaKopie();
      await t.vypadek('konec');
      await t.db.prijmi(a);
      await t.db.obnov();
      expect(t.pocetKopii('vadne')).toBe(1);
      expect(t.pocetKopii('ceka')).toBe(0);
      expect((await t.pocty()).slice(0, 3)).toEqual([3, 0, 7]);
    });

    it('souběžné odbavení a pád po zabrání, starý pokus nepřepíše nový', async () => {
      const { db } = await vytvor(), a = vstup();
      await db.prijmi({ ...a, ukoly: ['tym'] });
      let dokoncit!: (ok: boolean) => void, zacal!: () => void;
      const bezi = new Promise<void>(r => { zacal = r; });
      const stary = db.odbav(ted, async () => {
        zacal();
        return new Promise<boolean>(r => { dokoncit = r; });
      });
      await bezi;
      let pokusy = 0;
      const odesli = async () => { pokusy++; return true; };
      await db.odbav(ted + 10_000, odesli);
      expect(pokusy).toBe(0);
      await Promise.all([db.odbav(ted + 600_000, odesli), db.odbav(ted + 600_000, odesli)]);
      expect(pokusy).toBe(1);
      dokoncit(false);
      await stary;
      await db.odbav(ted + 3_600_000, odesli);
      expect(pokusy).toBe(1);
    });

    it('chyby neblokují další úkol, po 47,5 hodinách a devíti pokusech jedno upozornění za den', async () => {
      const { db } = await vytvor();
      for (let i = 0; i < 2; i++) await db.prijmi({ ...vstup(), ukoly: ['tym', 'tabulka'] });
      let chyby = 0, uspech = 0, varovani = 0;
      const proved = async (druh: string) => {
        if (druh === 'tym') { chyby++; throw new Error('TEST-osobní údaj'); }
        uspech++;
        return true;
      };
      const hlas = async () => { varovani++; return true; };
      for (const [minuty, pocet] of [[0, 2], [1, 2], [10, 4], [20, 4], [30, 6], [70, 8], [150, 10],
        [329, 10], [330, 12], [689, 12], [690, 14], [1409, 14], [1410, 16], [2849, 16], [2850, 18], [4300, 18]]) {
        await db.odbav(ted + minuty * 60_000, proved);
        expect(chyby).toBe(pocet);
        expect(uspech).toBe(2);
      }
      const now = ted + 4300 * 60_000;
      await Promise.all([db.upozorneni(now, hlas), db.upozorneni(now, hlas)]);
      expect(varovani).toBe(1);
      await db.upozorneni(now + 86_400_000, hlas);
      expect(varovani).toBe(2);
    });

    it('retence smaže po 1 095 dnech jen splatná podání včetně souborů a historie', async () => {
      const t = await vytvor();
      await t.db.prijmi(vstup('overeno', ted, true));
      await t.db.prijmi(vstup('overeno', ted + 1000, true));
      const konec = ted + 1095 * 86_400_000;
      await t.db.uklid(konec);
      expect(await t.pocty()).toEqual([1, 1, 3, 0, 1]);
      expect(t.pocetPriloh()).toBe(1);
      await t.db.uklid(konec + 1000);
      expect(await t.pocty()).toEqual([0, 0, 0, 0, 0]);
    });

    it('souběžné stejné ID přes pražskou půlnoc má jedno podání a jednu sadu úkolů', async () => {
      const t = await vytvor(), a = vstup();
      const b = { ...a, podani: { ...a.podani, prijato_utc: new Date(ted + 2000).toISOString() } };
      const r = await Promise.all([a, b, a].map(v => t.db.prijmi(v)));
      expect(r.map(x => x.druh).sort()).toEqual(['duplicita', 'duplicita', 'nove']);
      expect((await t.pocty()).slice(0, 3)).toEqual([1, 0, 3]);
      expect((await t.db.prijmi({ ...a, otisk: async () => 'TEST-jiné' })).druh).toBe('kolize');
    });

    it('souběžná kolize nepřepíše vítězné přílohy ani úkoly', async () => {
      const t = await vytvor(), a = vstup('overeno', ted, true), b = vstup('overeno', ted, true);
      b.podani.id = a.podani.id;
      b.soubory = [vstupSouboru('soubor', new File(['%PDF-TEST-jiný'], 'TEST-jiný.pdf'))];
      const r = await Promise.all([a, b].map(v => t.db.prijmi(v)));
      expect(r.map(x => x.druh).sort()).toEqual(['kolize', 'nove']);
      expect((await t.pocty()).slice(0, 3)).toEqual([1, 1, 3]);
      expect(t.pocetPriloh()).toBe(1);
    });

    it('při 999 záznamech zbývá jediné místo, ověřená pokračují a nový den začíná od nuly', async () => {
      const t = await vytvor();
      await t.nastav('podani', 999);
      const a = vstup('neovereno'), b = vstup('neovereno');
      const r = await Promise.all([a, b].map(v => t.db.prijmi(v)));
      expect(r.map(x => x.druh).sort()).toEqual(['kvota', 'nove']);
      expect((await t.db.prijmi(r[0].druh === 'nove' ? a : b)).druh).toBe('duplicita');
      expect((await t.db.prijmi(vstup())).druh).toBe('nove');
      expect(await t.pocet('podani')).toBe(1001);
      expect((await t.db.prijmi(vstup('neovereno', ted + 1000))).druh).toBe('nove');
    });

    it('poslední místo týmu, potvrzení a Tabulky získá vždy jen jeden', async () => {
      const t = await vytvor();
      await t.nastav('tym', 199);
      await t.nastav('potvrzeni', 99);
      await t.nastav('tabulka', 199);
      const r = await Promise.all([vstup(), vstup(), vstup()].map(v => t.db.prijmi(v)));
      expect(r.every(x => x.druh === 'nove')).toBe(true);
      expect(r.flatMap(x => 'ukoly' in x ? x.ukoly : []).sort()).toEqual(['potvrzeni', 'tabulka', 'tym']);
      expect((await t.pocty())[2]).toBe(3);
    });

    it('potvrzení se počítá dvakrát na adresu bez ohledu na velikost písmen', async () => {
      const t = await vytvor();
      await Promise.all(['test', 'Test', 'TEST'].map(jmeno => {
        const a = vstup();
        a.podani.pole.email = jmeno + '@example.com';
        return t.db.prijmi(a);
      }));
      expect(await t.pocet('potvrzeni')).toBe(2);
      expect((await t.pocty())[2]).toBe(8);
    });

    it('20 neověřených e-mailů a 20 podání s přílohami, další uloží jen text', async () => {
      const t = await vytvor();
      await t.nastav('neovereno', 19);
      await t.nastav('prilohy', 19);
      const v = [1, 2, 3].map(() => vstup('neovereno', ted, true));
      const r = await Promise.all(v.map(x => t.db.prijmi(x)));
      expect(r.filter(x => 'ukoly' in x && x.ukoly.includes('tym'))).toHaveLength(1);
      expect(r.filter(x => 'odmitnute' in x && x.odmitnute[0]?.duvod === 'limit')).toHaveLength(2);
      expect((await t.pocty()).slice(0, 3)).toEqual([3, 1, 4]);
      expect(t.pocetPriloh()).toBe(1);
      expect(await t.pocet('prilohy')).toBe(20);
      expect(await t.pocet('neovereno')).toBe(20);
    });

    it.each([false, true])('povýšení jen při shodě, druhý e-mail jen s přílohou (%s)', async (soubor) => {
      const t = await vytvor(), a = vstup('neovereno', ted, soubor);
      await t.db.prijmi(a);
      await t.db.odbav(ted, async () => true);
      const b = { ...a, podani: { ...a.podani, stav: 'overeno' as const, turnstile: 'overeno' } };
      expect((await t.db.prijmi({ ...b, otisk: async () => 'TEST-jiné' })).druh).toBe('kolize');
      const r = await Promise.all([t.db.prijmi(b), t.db.prijmi(b)]);
      expect(r.map(x => x.druh).sort()).toEqual(['duplicita', 'povyseno']);
      expect((await t.db.prijmi(a)).druh).toBe('duplicita');
      const odeslano: string[] = [];
      await t.db.odbav(ted, async (druh, p) => {
        odeslano.push(druh + '-' + p.stav);
        return true;
      });
      expect(odeslano.sort()).toEqual(soubor ? ['potvrzeni-overeno', 'tym-overeno'] : ['potvrzeni-overeno']);
      expect(await t.pocet('podani')).toBe(1);
      expect(await t.pocet('neovereno')).toBe(1);
      expect(await t.pocet('tym')).toBe(soubor ? 2 : 1);
    });

    it('selhání souboru zachová text i stejný seznam odmítnutých při opakování', async () => {
      const t = await vytvor(), a = vstup('overeno', ted, true);
      t.chybaPriloh(true);
      expect(await t.db.prijmi(a)).toMatchObject({ druh: 'nove', podani: { pole: a.podani.pole }, odmitnute: [{ duvod: 'uloziste' }] });
      t.chybaPriloh(false);
      expect(await t.db.prijmi(a)).toMatchObject({ druh: 'duplicita', odmitnute: [{ duvod: 'uloziste' }] });
      expect((await t.pocty()).slice(0, 3)).toEqual([1, 0, 3]);
    });

    it.each(['pred', 'behem'] as const)('výpadek %s zápisem vrátí celou transakci, obnova jen text', async kdy => {
      const t = await vytvor(), a = vstup('overeno', ted, true);
      await t.vypadek(kdy);
      expect(await t.db.prijmi(a)).toMatchObject({ druh: 'nove', ukoly: [], odmitnute: [{ duvod: 'uloziste' }] });
      await t.vypadek('konec');
      expect(await t.pocty()).toEqual([0, 0, 0, 0, 0]);
      await t.db.obnov();
      expect(t.pocetPriloh()).toBe(0);
      const zaznamy: unknown[] = [];
      await t.db.odbav(ted + 2000, async (_, p) => { zaznamy.push(p); return true; });
      expect(zaznamy).toHaveLength(2);
      for (const p of zaznamy) {
        expect(p).toMatchObject({ stav: 'neovereno', cesta: 'zaloha', pole: a.podani.pole });
        expect(p).not.toHaveProperty('prilohy');
      }
      expect((await t.db.prijmi({ ...a, podani: { ...a.podani, stav: 'neovereno' } })).druh).toBe('duplicita');
    });
  });
}
