import { dopln, texty } from '../jadro/texty';
import { denPosty, rezervujEmail, vypis } from '../uloziste/limity-r2';
import { limity } from '../jadro/limity';
import { den, hodina, pauza, predchozi, sLhutou, type Cekej } from '../jadro/cas';
import type { Site } from '../jadro/typy';
import type { PlatnyVstup } from '../jadro/vstup';
import { emailTymu, posli, upozorni } from '../posta/cloudflare';
import { posliPotvrzeni, potvrzeniNavstevnikovi, pripravPotvrzeni, zpravaPotvrzeni } from '../posta/potvrzeni';
import { pocetKopii } from '../soubory/nouzova';
import { NesouhlasiWeb } from '../uloziste/totoznost';
import { druhChyby, opakuj } from '../uloziste/opakovani';
import { NedostupnaDatabaze, type Databaze, type Prijem, type Proved } from '../uloziste/rozhrani';
import type { Env, Provoz } from './env';
import { nastaveni, odesli, zapisTabulky, znacka } from './tabulka';
import { chybaPrijmu, odpovez, zpravaLimitu } from './odpoved';

export function upozorniVypadek(env: Provoz, site: Site, now: number, text = texty(site).vypadekText) {
  const t = texty(site);
  return upozorni(env, site.from, `limity/${site.id}/${den(now)}/d1-vypadek`, `${t.brana}: ${site.title} – ${t.vypadek}`,
    text);
}

// Tři běhy úlohy po deseti minutách, s rezervou na posun jejího startu.
const VYPADEK_TRVA = 19 * 60_000;

/** Krátké přerušení spojení dožene další běh úlohy. Správci se hlásí až výpadek, který trvá. */
export async function stavDatabaze(env: Provoz, site: Site, now: number, rozhoduje: boolean, chyba?: { e: unknown }) {
  const klic = `limity/${site.id}/d1-selhani`;
  try {
    const drive = await env.BUCKET.head(klic);
    if (!chyba) {
      if (drive) await env.BUCKET.delete(klic);
      return;
    }
    console.warn('databaze-selhala', site.id, druhChyby(chyba.e));
    const od = Number(drive?.customMetadata?.od);
    if (!od) await env.BUCKET.put(klic, '', { customMetadata: { od: String(now) } });
    else if (now - od >= VYPADEK_TRVA)
      await upozorniVypadek(env, site, now, rozhoduje ? undefined : texty(site).vypadekKopieText);
  } catch {
    console.warn('stav-databaze-selhal', site.id);
  }
}

export function provozDatabaze(db: Databaze, site: Site, env: Provoz, fetcher: typeof fetch, now: () => number, prechod = false, souhrn = true, cekej: Cekej = pauza) {
  const t = texty(site);
  const tabulka = nastaveni(env, site);
  const proved: Proved = async (druh, p, posledni, otisk, signal) => {
    if (p.web !== site.id || !Object.hasOwn(site.forms, p.formular)) return false;
    const form = site.forms[p.formular];
    const odesliRadek: typeof fetch = (url, init) => {
      if (signal.aborted) throw Error('timeout');
      return fetcher(url, init);
    };
    if (prechod) {
      const bucket = env.BUCKET;
      const dnes = den(Date.parse(p.prijato_utc));
      const vlastni = await denPosty(bucket, site.id, dnes, otisk, 'd1');
      // Značka určuje stranu a den. Úspěch dokládá až výsledek konkrétního úkolu.
      const d = vlastni ? dnes : (await bucket.head(`limity/${site.id}/email/${otisk}`))?.customMetadata?.den;
      if (!d || signal.aborted) return false;
      if (druh === 'potvrzeni') return potvrzeniNavstevnikovi(env, site, form, p, d, signal);
      if (druh === 'tabulka' && !vlastni) {
        await zapisTabulky(env as Env, odesliRadek, site, p, d, now());
        return (await bucket.head(znacka(site.id, d, p.id)))?.customMetadata?.stav === 'ano';
      }
      if (druh === 'tym') {
        const sPrilohou = p.stav === 'overeno' && !!p.prilohy?.length;
        const id = p.id + (sPrilohou ? '-prilohy' : '');
        if (!vlastni) {
          const m = (await bucket.head(`podani/${site.id}/${d}/${p.id}.json`))?.customMetadata;
          if (m?.otisk !== otisk || m.email === 'ceka') return false;
          if (m.email === 'ano') {
            const prilozil = m.prilozeno ? m.prilozeno === 'ano' : m.stav === 'overeno' && Number(m.prilohy) > 0;
            if (!sPrilohou || prilozil) return true;
          }
        }
        // Společné rezervace zůstanou v R2 i po návratu ze zápisu do D1.
        const podani = await vypis(bucket, `podani/${site.id}/${dnes}/`);
        if (!await rezervujEmail(bucket, `limity/${site.id}/${dnes}/`, id, p.stav, podani, limity(site))) return false;
      }
    }
    if (signal.aborted) return false;
    if (druh === 'tym') return emailTymu(env, site, form, p, posledni ? 'bez-priloh' : 'opakovat', signal);
    if (druh === 'tabulka') return !!tabulka && (await odesli(odesliRadek, tabulka, site, p, now())).stav === 'ano';
    const potvrzeni = pripravPotvrzeni(site, form, p);
    return !!potvrzeni && posliPotvrzeni(env, site, p, potvrzeni);
  };

  const hlaseni = () => db.upozorneni(now(), (druh, dnes, odlozeno) => {
    if (druh === 'odlozeno') return posli(env, site.from, [env.ADMIN_TO], `${t.brana}: ${site.title} – ${t.odlozeno} (${odlozeno})`,
      dopln(t.odlozenoText, { web: site.title, pocet: odlozeno }));
    const zprava = druh === 'potvrzeni' ? zpravaPotvrzeni(site, dnes) : zpravaLimitu(site, dnes, druh === 'kvota' ? 'kvota' : 'limit');
    return posli(env, site.from, [env.ADMIN_TO], ...zprava);
  });

  // Značky v R2 fungují i při výpadku D1. Příjem a cron sdílejí stejnou značku.
  const denne = (druh: string, predmet: string, text: string) =>
    upozorni(env, site.from, `limity/${site.id}/${den(now())}/d1-${druh}`, `${t.brana}: ${site.title} – ${predmet}`, text);
  const vypadek = () => upozorniVypadek(env, site, now());

  async function prehled() {
    const vadne = await pocetKopii(env.BUCKET, site.id, 'vadne');
    if (vadne) await denne('vadne', t.vadne, dopln(t.vadneText, { pocet: vadne }));
    if (!souhrn || hodina(now()) !== 7) return;
    const vcera = predchozi(den(now()));
    const nouzove = await pocetKopii(env.BUCKET, site.id, 'ceka');
    const s = await sLhutou(db.souhrn(vcera));
    if (!s.prijato && !s.ceka && !s.odlozeno && !nouzove && !vadne) return;
    await denne('souhrn', t.souhrnPredmet + ' ' + vcera, [
      dopln(t.prehled, { ...s, den: vcera }),
      dopln(t.fronta, { ...s, nouzove, vadne }),
    ].join('\n'));
  }

  async function prijmi(v: PlatnyVstup, p: Prijem, ctx: Pick<ExecutionContext, 'waitUntil'>) {
    let vysledek;
    try {
      vysledek = await db.prijmi(tabulka ? p : { ...p, ukoly: p.ukoly.filter(k => k !== 'tabulka') });
    } catch (e) {
      if (e instanceof NesouhlasiWeb) throw e;
      return chybaPrijmu(v);
    }
    const odpoved = odpovez(v, vysledek);
    if (vysledek.druh === 'nove' || vysledek.druh === 'povyseno') {
      if (vysledek.ukoly.length) ctx.waitUntil(db.odbav(now(), proved, v.id, now).catch(vypadek));
      ctx.waitUntil(vysledek.podani.cesta === 'zaloha' ? vypadek() : hlaseni().catch(vypadek));
    } else if (vysledek.druh === 'kvota') ctx.waitUntil(hlaseni().catch(vypadek));
    return odpoved;
  }

  async function cron(beh: 'worker' | 'server' = 'worker') {
    let chyba: { e: unknown } | undefined;
    await opakuj(site.id, async () => {
      let nedostupna: NedostupnaDatabaze | undefined;
      // Výpadek souborů nesmí zastavit poštu k podáním, která už jsou v databázi.
      await db.obnov(!!tabulka).catch(e => {
        if (e instanceof NesouhlasiWeb) throw e;
        if (e instanceof NedostupnaDatabaze) nedostupna = e;
        else console.warn('obnova-selhala');
      });
      await db.odbav(now(), proved, undefined, now);
      await hlaseni();
      if (nedostupna) throw nedostupna;
    }, cekej).catch(e => {
      if (e instanceof NesouhlasiWeb) throw e;
      chyba = { e };
    });
    await stavDatabaze(env, site, now(), souhrn, chyba);
    await prehled().catch(() => console.warn('prehled-kopii-selhal'));
    await (beh === 'worker' ? sLhutou(db.uklid(now()), 30_000) : db.uklid(now())).catch(e => {
      if (e instanceof NesouhlasiWeb) throw e;
      console.warn('uklid-selhal');
    });
  }

  return { prijmi, cron };
}
