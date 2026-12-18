// Ranní souhrn za předchozí den. Čte jen výpisy s metadaty, žádné R2.get.
import { cs, dopln, texty, type Texty } from '../jadro/texty';
import type { Site } from '../jadro/typy';
import type { Env } from '../beh/env';
import { den, hodina, predchozi } from '../jadro/cas';
import { vypis } from '../uloziste/limity-r2';
import { posli } from './cloudflare';
import { htmlSouhrnu, type WebSouhrnu } from './sablona';
import { stavZalohy } from '../uloziste/zaloha';
import { stavTabulky, textTabulky, type PoctyTabulky } from '../beh/tabulka';

/** Cron 0 5,6 * * * (UTC). Pokračuje jen v 7 h pražského času, v zimě i v létě. */
export async function ranniSouhrn(env: Env, sites: Site[], now: number) {
  if (hodina(now) !== 7) return false;
  return souhrn(env, sites, predchozi(den(now)));
}

const cas = (iso: string | undefined) =>
  iso ? new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit' }).format(Date.parse(iso)) : '--:--';
/** Podezřelá podání se v souhrnu počítají všechna, vypisuje se jen prvních pár řádků. */
export const RADKU_PODEZRELYCH = 20;
function stav(t: Texty, klic: string) {
  return klic === 'overeno' ? t.overeniOk : klic === 'neovereno' ? t.overeniNe : '?';
}

function poznamky(t: Texty, x: Record<string, string>) {
  return [
    ...(x.stav === 'podezrele' ? [t.pastStara] : []),
    ...(x.past === 'vyplnena' ? [t.past] : []),
    ...(x.email === 'limit' ? [t.bezPosty] : []),
    ...(x.email === 'ceka' ? [t.ceka] : []),
    ...(x.cesta === 'zaloha' ? [t.zaloha] : []),
    ...(Number(x.prilohy || 0) > 0 ? [t.pocetPriloh + ' ' + x.prilohy] : []),
  ];
}

export function textSouhrnu(den: string, data: { site: Site; podani: R2Object[]; podezrele: R2Object[]; tabulka?: PoctyTabulky | null }[]) {
  const uvod = data.length ? texty(data[0].site) : cs;
  if (data.every((d) => !d.podani.length && !d.podezrele.length)) return uvod.souhrnPrazdny;
  const out = [`${uvod.souhrnText} ${den}.`, ''];
  for (const { site, podani, podezrele, tabulka } of data) {
    const t = texty(site);
    const m = (o: R2Object) => o.customMetadata || {};
    const overena = podani.filter((o) => m(o).stav === 'overeno').length;
    const neoverena = podani.filter((o) => m(o).stav !== 'overeno').length;
    const limit = podani.filter((o) => m(o).email === 'limit').length;
    out.push(`${site.title}: ${t.overena} ${overena}, ${t.neoverena} ${neoverena}, ${t.podezrela} ${podezrele.length}, ${t.nadLimit} ${limit}`);
    if (tabulka) out.push(textTabulky(tabulka, t.tabulka));
    const vse = [...podani, ...podezrele.slice(0, RADKU_PODEZRELYCH)].sort((a, b) => (m(a).cas || '').localeCompare(m(b).cas || ''));
    for (const o of vse) {
      const x = m(o);
      const zprava = (x.zprava || '').replace(/\s+/g, ' ');
      out.push(
        `- ${cas(x.cas)} ${x.formular || '?'} | ${x.jmeno || '-'} | ${x.odesilatel || '-'} | Turnstile ${stav(t, x.turnstile || x.stav)}` +
          poznamky(t, x).map(p => ' | ' + p).join('') +
          (zprava ? `\n  ${zprava}` : ''),
      );
    }
    out.push('');
  }
  return out.join('\n').trimEnd();
}

/** Data jednoho webu pro HTML souhrn (stejná čísla a řádky jako textová verze). */
export function webSouhrnu(x: { site: Site; podani: R2Object[]; podezrele: R2Object[]; tabulka?: PoctyTabulky | null }): WebSouhrnu {
  const m = (o: R2Object) => o.customMetadata || {};
  const t = texty(x.site);
  const vse = [...x.podani, ...x.podezrele.slice(0, RADKU_PODEZRELYCH)].sort((a, b) => (m(a).cas || '').localeCompare(m(b).cas || ''));
  return {
    site: x.site,
    ...(x.tabulka ? { tabulka: textTabulky(x.tabulka, t.tabulka) } : {}),
    overena: x.podani.filter((o) => m(o).stav === 'overeno').length,
    neoverena: x.podani.filter((o) => m(o).stav !== 'overeno').length,
    podezrela: x.podezrele.length,
    limit: x.podani.filter((o) => m(o).email === 'limit').length,
    radky: vse.map((o) => {
      const r = m(o);
      return {
        cas: cas(r.cas),
        formular: x.site.forms[r.formular || '']?.title || r.formular || '?',
        jmeno: r.jmeno || '',
        odesilatel: r.odesilatel || '',
        stav: 'Turnstile ' + stav(t, r.turnstile || r.stav),
        poznamky: poznamky(t, r),
        zprava: (r.zprava || '').replace(/\s+/g, ' '),
      };
    }),
  };
}

/** Souhrn po webech: každý web s podáním (i podezřelým nebo zadrženým) dostane vlastní e-mail ze svého odesílatele na ADMIN_TO.
 * Za den bez podání nic neposílá. Vrací true, když vše potřebné odešlo. */
export async function souhrn(env: Env, sites: Site[], d: string) {
  // Záloha D1, která ještě není v R2, je událost: přijde zvlášť systémový e-mail. Jde první, aby odešla i při výpadku R2.
  const zaloha = await stavZalohy(env);
  const t = sites.length === 1 ? texty(sites[0]) : cs;
  const zalohaOk = !zaloha?.length || (await posli(env, env.MAIL_FROM, [env.ADMIN_TO], dopln(t.d1Predmet, { den: d }), textZalohy(zaloha, t)));
  const data = await Promise.all(
    sites.map(async (site) => {
      const podani = await vypis(env.BUCKET, `podani/${site.id}/${d}/`);
      return { site, podani, podezrele: await vypis(env.BUCKET, `podezrele/${site.id}/${d}/`), tabulka: podani.length ? await stavTabulky(env, site, d, podani) : null };
    }),
  );
  const sPodanim = data.filter((x) => x.podani.length || x.podezrele.length);
  if (!sPodanim.length) return zalohaOk;
  const vysledky = await Promise.all(
    sPodanim.map((x) =>
      posli(env, x.site.from, [env.ADMIN_TO], `${x.site.title}: ${texty(x.site).souhrnPredmet} ${d}`, {
        text: textSouhrnu(d, [x]),
        html: htmlSouhrnu(d, webSouhrnu(x)),
      }),
    ),
  );
  return zalohaOk && vysledky.every(Boolean);
}

export function textZalohy(radky: NonNullable<Awaited<ReturnType<typeof stavZalohy>>>, t = cs) {
  const ceka = radky.filter((r) => r.stav === 'ceka').length;
  const odlozeno = radky.filter((r) => r.stav === 'odlozeno').length;
  return [
    dopln(t.d1Text, { ceka, odlozeno }) + (radky.length >= 50 ? ' (' + t.d1Vyber + ')' : '') + '.',
    t.d1Postup,
    '',
    ...radky.map((r) => `- ${r.den} ${r.web} ${r.id.slice(0, 12)} | ${r.stav} | ${t.pokusy} ${r.pokusy}${r.chyba ? ` | ${r.chyba}` : ''}`),
  ].join('\n');
}
