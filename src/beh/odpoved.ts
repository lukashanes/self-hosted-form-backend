import { limity } from '../jadro/limity';
import { dopln, texty } from '../jadro/texty';
import type { Vysledek } from '../uloziste/rozhrani';
import type { OdmitnuteSoubory } from '../uloziste/metadata';
import type { Site } from '../jadro/typy';
import type { PlatnyVstup } from '../jadro/vstup';

export function chybaPrijmu(vstup: PlatnyVstup) {
  const email = vstup.site.team;
  return vstup.odpoved(503, { chyba: `${texty(vstup.site).chyba} ${email}`, email });
}

export function odpovez({ odpoved, site, id }: PlatnyVstup, vysledek: Vysledek) {
  const t = texty(site);
  if (vysledek.druh === 'kolize')
    return odpoved(409, { kod: 'kolize-id', chyba: t.kolize, email: site.team });
  if (vysledek.druh === 'kvota')
    return odpoved(503, { chyba: `${t.kvota} ${site.team}`, email: site.team });
  const seznam: OdmitnuteSoubory = vysledek.druh === 'duplicita' ? vysledek.odmitnute : vysledek.podani.odmitnute ?? vysledek.odmitnute;
  const odmitnuto = seznam.map(({ nazev, duvod }) => ({ nazev, duvod: t[`soubor_${duvod}`] || '' }));
  return odpoved(200, {
    potvrzenka: id.slice(0, 12), ...(odmitnuto.length ? { odmitnuto } : {}),
    ...(seznam.celkem ? { odmitnutoCelkem: seznam.celkem } : {}),
  });
}

export function zpravaLimitu(site: Site, dnes: string, druh: 'kvota' | 'limit' | 'obnova'): [string, string] {
  const t = texty(site);
  const hodnoty = { ...limity(site), web: site.title, den: dnes };
  return druh === 'kvota'
    ? [dopln(t.kvotaPredmet, hodnoty), dopln(t.kvotaText, hodnoty)]
    : [dopln(t.limitPredmet, hodnoty), dopln(druh === 'obnova' ? t.limitObnova : t.limitText, hodnoty)];
}
