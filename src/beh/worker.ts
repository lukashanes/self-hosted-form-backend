// Cloudflare Worker: příjem, práce po odpovědi a cron.
import { dopln, texty } from '../jadro/texty';
import { limity } from '../jadro/limity';
import { turnstile } from '../antispam/turnstile';
import { den, prahaCas, sLhutou, type Cekej } from '../jadro/cas';
import { pripravPodani } from '../jadro/podani';
import type { Site } from '../jadro/typy';
import { prectiVstup, type PlatnyVstup } from '../jadro/vstup';
import { posli, upozorni } from '../posta/cloudflare';
import { potvrzeniNavstevnikovi } from '../posta/potvrzeni';
import { ranniSouhrn } from '../posta/souhrn';
import { r2Stare, type VysledekR2 } from '../uloziste/r2-stare';
import { dokoncitEmail, obnova, odesliPokus, upozorniD1 } from './zaloha';
import { prechod, type Env } from './env';
import { provozDatabaze, stavDatabaze, upozorniVypadek } from './databaze';
import { d1 } from '../uloziste/d1';
import { kopie } from '../uloziste/kopie';
import { NesouhlasiUUID, NesouhlasiWeb, overDvojici, totoznost, zapomenOvereni, znackaR2 } from '../uloziste/totoznost';
import { opakuj } from '../uloziste/opakovani';
import { nouzovaKopie } from '../soubory/nouzova';
import { dohnatTabulky, zapisTabulky } from './tabulka';
import { chybaPrijmu, odpovez, zpravaLimitu } from './odpoved';

export { chybaPrijmu, odpovez, zpravaLimitu };

export const CRON_SOUHRN = '0 5,6 * * *';

export interface Deps {
  sites: Site[];
  now: () => number;
  fetch: typeof fetch;
  /** Pauza před opakováním po chybě databáze. */
  cekej?: Cekej;
}
type Ctx = Pick<ExecutionContext, 'waitUntil'>;

function neshoda(env: Env, site: Site, now: number, e: NesouhlasiWeb) {
  const t = texty(site);
  const klic = `limity/${site.id}/${den(now)}/d1-totoznost`;
  const predmet = `${t.brana}: ${site.title} – ${t.neshoda}`;
  if (e instanceof NesouhlasiUUID) return env.ZALOHA
    ? upozorniD1(env, klic, predmet, t.neshodaText, now)
    : posli(env, site.from, [env.ADMIN_TO], predmet, t.neshodaText).then(() => {});
  return upozorni(env, site.from, klic, predmet, t.neshodaText);
}

export async function handle(req: Request, env: Env, ctx: Ctx, d: Deps): Promise<Response> {
  const vstup = await prectiVstup(req, d.sites);
  if (vstup instanceof Response) return vstup;

  const over = turnstile(d.fetch, env['TS_' + vstup.site.turnstile]);
  const prijem = await pripravPodani(vstup, over, d.now);
  try {
    const { site, id } = vstup;
    const { db, rezim, rozhodujeD1, dvojite } = prechod(env, site);
    const chybaKopie = (e: unknown) => e instanceof NesouhlasiWeb ? neshoda(env, site, d.now(), e) : console.warn('kopie-selhala', site.id, id);
    if (rozhodujeD1 && db) {
      const uloziste = d1(db, env.BUCKET, site, d.now, rezim === 'nove' ? 'jen-d1' : 'do-r2');
      try {
        const odpoved = await provozDatabaze(uloziste, site, env, d.fetch, d.now, true).prijmi(vstup, prijem, ctx);
        if (rezim === 'dvoji-nove' && odpoved.status === 200)
          ctx.waitUntil(overDvojici(db, env.BUCKET, site.id).then(() => kopie(db, env.BUCKET, site.id, d.now).doR2(id)).catch(chybaKopie));
        return odpoved;
      } catch (e) {
        if (!(e instanceof NesouhlasiWeb)) throw e;
        ctx.waitUntil(neshoda(env, site, d.now(), e));
        if (e instanceof NesouhlasiUUID) return chybaPrijmu(vstup);
      }
    }
    if (rezim === 'nove') {
      const r = await sLhutou(nouzovaKopie(env.BUCKET, prijem, limity(site), await prijem.otisk()));
      if (!db) ctx.waitUntil(upozorniVypadek(env, site, d.now()));
      return odpovez(vstup, r);
    }
    const vysledek = await r2Stare(env.BUCKET, env.ZALOHA, dvojite, limity(site)).prijmi(prijem);
    if (db && dvojite && !rozhodujeD1 && 'podani' in vysledek && !vysledek.podani.cesta) {
      const klic = `podani/${site.id}/${den(Date.parse(vysledek.podani.prijato_utc))}/${id}.json`;
      ctx.waitUntil(overDvojici(db, env.BUCKET, site.id).then(() => kopie(db, env.BUCKET, site.id, d.now).doD1(klic)).catch(chybaKopie));
    }
    const odpoved = odpovez(vstup, vysledek);
    naplanuj(env, ctx, d, vstup, vysledek, Date.parse(prijem.podani.prijato_utc));
    return odpoved;
  } catch {
    return chybaPrijmu(vstup);
  }
}

function naplanuj(env: Env, ctx: Ctx, d: Deps, { site, form }: PlatnyVstup, vysledek: VysledekR2, now: number) {
  const dnes = den(now);
  if (vysledek.dokoncitEmail)
    ctx.waitUntil(dokoncitEmail(env, d.sites, vysledek.dokoncitEmail, now).catch(() => console.warn('dokonceni-emailu-selhalo', site.id)));
  if (vysledek.druh === 'nove' || vysledek.druh === 'povyseno') {
    const { ukoly, podani } = vysledek;
    if (vysledek.pokus) ctx.waitUntil(odesliPokus(env, site, podani, vysledek.pokus, now).catch(() => console.warn('dokonceni-emailu-selhalo', site.id)));
    if (ukoly.includes('potvrzeni')) ctx.waitUntil(potvrzeniNavstevnikovi(env, site, form, podani, dnes));
    if (ukoly.includes('tabulka')) ctx.waitUntil(zapisTabulky(env, d.fetch, site, podani, dnes, now));
  }
  if (vysledek.upozorneni === 'kvota' || vysledek.upozorneni === 'limit')
    ctx.waitUntil(upozorni(env, site.from, `limity/${site.id}/${dnes}`, ...zpravaLimitu(site, dnes, vysledek.upozorneni)));
  if (vysledek.upozorneni === 'zaloha') {
    const t = texty(site);
    ctx.waitUntil(upozorniD1(env, `zaloha/${dnes}`, t.r2Predmet, dopln(t.r2Text, { cas: prahaCas(now) }), now));
  }
}

export const deps = (sites: Site[]): Deps => ({ sites, now: Date.now, fetch: (i, init) => fetch(i, init) });

export async function cron(env: Env, d: Deps, ranni = false) {
  if (ranni) return ranniSouhrn(env, d.sites.filter(s => !prechod(env, s).rozhodujeD1), d.now());
  const stare = obnova(env, d.sites, d.now()).then(() => dohnatTabulky(env, d.sites, d.now(), d.fetch));
  const weby = d.sites.map(async site => {
    const { db, rezim, rozhodujeD1 } = prechod(env, site);
    if (!db) return;
    // Doběhnou i úkoly z minulého režimu. Při návratu z nove se doplní záznamy vzniklé jen v D1.
    const uloziste = d1(db, env.BUCKET, site, d.now, rezim === 'nove' ? 'jen-d1' : 'do-r2');
    try {
      await opakuj(site.id, () => sLhutou(totoznost(db, site.id, znackaR2(env.BUCKET, site.id))), d.cekej);
      await provozDatabaze(uloziste, site, env, d.fetch, d.now, true, rozhodujeD1, d.cekej).cron();
    } catch (e) {
      zapomenOvereni(db);
      return e instanceof NesouhlasiWeb ? neshoda(env, site, d.now(), e) : stavDatabaze(env, site, d.now(), rozhodujeD1, { e });
    }
    const k = kopie(db, env.BUCKET, site.id, d.now);
    await Promise.all([k.dobehniD1(), k.dobehniR2(rezim !== 'nove')].map(p =>
      p.catch(() => console.warn('doplneni-selhalo', site.id))));
  });
  await Promise.all([stare, ...weby]);
}

export const worker = (sites: Site[]) => ({
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => handle(req, env, ctx, deps(sites)),
  /** `0 5,6 * * *` ranní souhrn, ostatní cron (každých 10 minut) obnova zálohy, dokončení e-mailů a zápisy do Google Tabulky. */
  scheduled: (c: ScheduledController, env: Env, ctx: ExecutionContext) =>
    ctx.waitUntil(cron(env, deps(sites), c.cron === CRON_SOUHRN)),
} satisfies ExportedHandler<Env>);
