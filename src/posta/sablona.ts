// Podoba e-mailů brány: HTML pro poštovní programy a textová verze vedle něj.
// Jeden rámec pro všechny weby, barvy podle webu. Vše od návštěvníka se escapuje,
// odkazy jen https: (mailto: a tel: se nepoužívají, v Outlooku na počítači otevíraly prázdný prohlížeč).
import type { Form, Site, TextPotvrzeni, Podani, Vzhled } from '../jadro/typy';
import { dopln, texty } from '../jadro/texty';
import { souhlasi } from '../jadro/vstup';
export type { Vzhled } from '../jadro/typy';

export interface Obsah { text: string; html: string }
const VYCHOZI: Vzhled = { hlavicka: '#1f2937', akcent: '#2563eb' };
export const vzhled = (site: Site) => {
  const v = site.vzhled || VYCHOZI;
  return { ...v, pozadi: v.pozadi || '#f2f4f7', okraj: v.okraj || '#e3e7ed', plocha: v.plocha || '#f6f7f9', roh: v.roh ?? 8 };
};

/** České popisky polí. Neznámé pole se ukáže pod svým názvem. */
export const POPISKY: Record<string, string> = {
  name: 'Jméno', jmeno: 'Jméno', firma: 'Firma', company: 'Firma', company_name: 'Firma', company_id: 'IČO',
  email: 'E-mail', phone: 'Telefon', telefon: 'Telefon', message: 'Zpráva', zprava: 'Zpráva', context: 'Kontext',
  consent: 'Souhlas', privacy: 'Souhlas se zpracováním', souhlas: 'Souhlas', newsletter: 'Newsletter',
  intent: 'Typ zprávy', topic: 'Téma', lang: 'Jazyk', street: 'Ulice', city: 'Město', postal_code: 'PSČ', country: 'Země',
  shop_url: 'E-shop', eventType: 'Typ akce', service: 'Služba', date: 'Datum', location: 'Místo', guests: 'Počet hostů',
  kurz: 'Kurz', dite: 'Dítě', narozeni: 'Rok narození', rodic: 'Rodič', interest: 'Typ zájmu', lead_type: 'Typ poptávky',
  flavors: 'Příchutě', quantity: 'Počet kusů', deadline: 'Požadovaný termín', design_support: 'Grafické podklady',
  subscription: 'Odběr', _sourceUrl: 'Zdrojová stránka', landing_page: 'Vstupní stránka', referrer: 'Přišel z',
  vek: 'Věk dítěte', nastup: 'Předpokládaný nástup', dochazka: 'Docházka',
  utm_source: 'utm_source', utm_medium: 'utm_medium', utm_campaign: 'utm_campaign', utm_term: 'utm_term', utm_content: 'utm_content',
};
const POPISKY_EN: Record<string, string> = {
  name: 'Name', jmeno: 'Name', firma: 'Company', company: 'Company', company_name: 'Company', company_id: 'Company ID',
  email: 'Email', phone: 'Phone', telefon: 'Phone', message: 'Message', zprava: 'Message', context: 'Context',
  consent: 'Consent', privacy: 'Data processing consent', souhlas: 'Consent', newsletter: 'Newsletter',
  intent: 'Message type', topic: 'Topic', lang: 'Language', street: 'Street', city: 'City', postal_code: 'Postal code',
  country: 'Country', shop_url: 'Online store', eventType: 'Event type', service: 'Service', date: 'Date', location: 'Location',
  guests: 'Guests', kurz: 'Course', dite: 'Child', narozeni: 'Year of birth', rodic: 'Parent', interest: 'Interest',
  lead_type: 'Enquiry type', flavors: 'Flavours', quantity: 'Quantity', deadline: 'Deadline', design_support: 'Design support',
  subscription: 'Subscription', _sourceUrl: 'Source page', landing_page: 'Landing page', referrer: 'Referrer',
  vek: 'Age', nastup: 'Expected start', dochazka: 'Attendance',
};
const ZPRAVA = ['message', 'zprava'];
const TECHNICKE = ['_sourceUrl', 'landing_page', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
function hodnota(site: Site, form: Form, k: string, v: string) {
  if (form.fields[k]?.type === 'consent') return souhlasi(v) ? texty(site).ano : texty(site).ne;
  const volby = site.hodnoty?.[k];
  return volby && Object.hasOwn(volby, v) ? volby[v] : v;
}
const https = (v: string) => /^https:\/\/[^\s"'<>]{1,1000}$/.test(v);
const kB = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} kB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
const PISMO = "font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
// Outlook kreslí e-maily jádrem Wordu: písmo do vnořených tabulek nedědí, odsazení u <div> ignoruje a tlačítko
// bez VML nemá tvar. Proto má každá buňka vlastní písmo a přesné řádkování, plochy jsou buňky tabulek
// a e-mail nemá žádné tlačítko (VML tvar ořezával text, mailto odkaz otevíral prázdný prohlížeč; odpovídá se běžnou odpovědí). Před vydáním vykreslit náhled Wordem.
const BUNKA = `${PISMO};mso-line-height-rule:exactly`;
const NEZALOMIT = 'white-space:nowrap';

/** Hodnota pole jako HTML: e-mail a telefon jako odkaz, https adresa jako odkaz, jinak text se zalomením. */
function bunka(site: Site, form: Form, k: string, v: string, akcent: string) {
  const a = (href: string, text: string) => `<a href="${esc(href)}" style="color:${akcent};text-decoration:underline">${esc(text)}</a>`;
  const typ = form.fields[k]?.type;
  // E-mail a telefon jen jako text: mailto/tel odkaz otevíral v Outlooku na počítači prázdný prohlížeč.
  if (typ === 'email' || typ === 'phone' || k === 'telefon') return `<span style="${NEZALOMIT}">${esc(v)}</span>`;
  if (https(v)) return a(v, v);
  return esc(hodnota(site, form, k, v)).replace(/\n/g, '<br>');
}

const radek = (label: string, html: string) =>
  `<tr><td valign="top" width="150" style="width:150px;padding:9px 14px 9px 0;border-top:1px solid #edf0f4;${BUNKA};font-size:13px;line-height:20px;color:#667085">${esc(label)}</td>` +
  `<td valign="top" style="padding:9px 0;border-top:1px solid #edf0f4;${BUNKA};font-size:15px;line-height:22px;color:#1d2433;overflow-wrap:anywhere;word-break:break-word">${html}</td></tr>`;
const sekce = (nadpis: string, obsah: string) =>
  `<tr><td style="padding:0 28px 22px;${BUNKA}"><h2 style="margin:0 0 10px;${BUNKA};font-size:15px;line-height:22px;color:#1d2433">${esc(nadpis)}</h2>${obsah}</td></tr>`;
const tabulka = (radky: string) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;border-collapse:collapse">${radky}</table>`;

/** Společný rámec: šedé pozadí, bílá karta 620 px, barevná hlavička webu, patička. */
export function ramec(o: { site: Site; titulek: string; preheader: string; telo: string; paticka: string }) {
  const v = vzhled(o.site);
  return `<!doctype html>
<html lang="${o.site.jazyk ?? 'cs'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(o.titulek)}</title>
<style>@media only screen and (max-width:600px){.k{padding:12px 6px!important}}</style></head>
<body style="margin:0;padding:0;background:${v.pozadi};${PISMO};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:${v.pozadi}">${esc(o.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${v.pozadi}" style="background:${v.pozadi}"><tr><td class="k" align="center" style="padding:28px 14px">
<!--[if mso]><table role="presentation" width="620" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="width:100%;max-width:620px;background:#ffffff;border:1px solid ${v.okraj};border-radius:${v.roh}px;border-collapse:separate;${PISMO}">
<tr><td bgcolor="${v.hlavicka}" style="background:${v.hlavicka};border-radius:${Math.max(0, v.roh - 1)}px ${Math.max(0, v.roh - 1)}px 0 0;padding:16px 28px;${BUNKA};font-size:18px;line-height:24px;font-weight:bold;color:#ffffff">${esc(o.site.title)}<span style="color:${v.tecka || v.akcent}"> &#9679;</span></td></tr>
${o.telo}
<tr><td bgcolor="#f8f9fb" style="background:#f8f9fb;border-top:1px solid ${v.okraj};border-radius:0 0 ${Math.max(0, v.roh - 1)}px ${Math.max(0, v.roh - 1)}px;padding:14px 28px;${BUNKA};font-size:12px;line-height:19px;color:#667085">${o.paticka}</td></tr>
</table><!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
}

/** E-mail týmu k jednomu podání: HTML a stejný obsah jako text. */
export function obsahTymu(o: {
  site: Site; form: Form; p: Podani; jmeno: string; email: string; prilozeno: boolean; adminTo: string;
}): Obsah {
  const { site, form, p } = o;
  const v = vzhled(site);
  const t = texty(site);
  const popisek = (k: string) => site.popisky?.[k] || (site.jazyk === 'en' ? POPISKY_EN : POPISKY)[k] || k;
  const pole = Object.entries(p.pole).filter(([, x]) => x !== '');
  const zpravy = pole.filter(([k]) => ZPRAVA.includes(k));
  const technicke = pole.filter(([k]) => TECHNICKE.includes(k));
  const udaje = pole.filter(([k]) => !ZPRAVA.includes(k) && !TECHNICKE.includes(k));
  const neovereno = p.stav === 'neovereno';
  const prilohy = p.prilohy || [];
  const titulek = o.jmeno || o.email || t.nove;
  const odpoved = /^[^\s@<>"']+@[^\s@<>"']+$/.test(o.email) ? o.email : '';
  const poznamkaPriloh = prilohy.length
    ? o.prilozeno ? t.prilozeno : dopln(neovereno ? t.neprilozeno : t.chybaPriloh, { spravce: o.adminTo })
    : '';

  const telo = [
    neovereno
      ? `<tr><td bgcolor="#fff4e5" style="background:#fff4e5;border-bottom:1px solid #f5d9a8;padding:12px 28px;${BUNKA};font-size:14px;line-height:21px;color:#7a4b00"><strong>${esc(t.neovereno)}.</strong> ${esc(t.varovani)}</td></tr>`
      : '',
    `<tr><td style="padding:24px 28px 18px;${BUNKA}"><p style="margin:0 0 6px;${BUNKA};font-size:13px;line-height:19px;color:#667085">${esc(form.title)} · ${esc(site.title)}</p>` +
      `<h1 style="margin:0;${BUNKA};font-size:24px;line-height:31px;font-weight:bold;color:#1d2433;overflow-wrap:anywhere">${esc(titulek)}</h1></td></tr>`,
    ...zpravy.map(([k, x]) =>
      `<tr><td style="padding:0 28px 22px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate"><tr>` +
        `<td bgcolor="${v.plocha}" style="background:${v.plocha};border-left:4px solid ${v.akcent};border-radius:0 ${Math.min(v.roh, 14)}px ${Math.min(v.roh, 14)}px 0;padding:14px 18px;${BUNKA};font-size:15px;line-height:24px;color:#1d2433;overflow-wrap:anywhere;word-break:break-word">` +
        `${zpravy.length > 1 || k !== 'message' ? `<span style="font-size:12px;color:#667085">${esc(popisek(k))}</span><br>` : ''}${esc(x).replace(/\n/g, '<br>')}</td></tr></table></td></tr>`,
    ),
    udaje.length ? sekce(t.udaje, tabulka(udaje.map(([k, x]) => radek(popisek(k), bunka(site, form, k, x, v.akcent))).join(''))) : '',
    prilohy.length || p.odmitnute?.length
      ? sekce(
          `${t.prilohy} (${prilohy.length})`,
          tabulka(prilohy.map((f, i) => radek(`${i + 1}.`, `${esc(f.nazev)} <span style="color:#667085">· ${kB(f.bajtu)}</span>`)).join('')) +
            (poznamkaPriloh ? `<p style="margin:10px 0 0;font-size:13px;line-height:20px;color:#667085">${esc(poznamkaPriloh)}</p>` : '') +
            (p.odmitnute?.length
              ? `<p style="margin:10px 0 0;font-size:13px;line-height:20px;color:#b42318">${esc(t.odmitnute)}: ${p.odmitnute.map((x) => `${esc(x.nazev)} (${esc(t[`soubor_${x.duvod}`])})`).join(', ')}</p>`
              : ''),
        )
      : '',
    odpoved
      ? `<tr><td style="padding:0 28px 24px;${BUNKA};font-size:14px;line-height:21px;color:#1d2433"><strong>${esc(t.jak)}:</strong> ${esc(t.odpoved)} <span style="${NEZALOMIT}">${esc(odpoved)}</span>.</td></tr>`
      : '',
    technicke.length ? sekce(t.odkud, tabulka(technicke.map(([k, x]) => radek(popisek(k), bunka(site, form, k, x, v.akcent))).join(''))) : '',
  ].join('\n');

  const stranka = https(p.stranka) ? `<a href="${esc(p.stranka)}" style="color:#667085">${esc(p.stranka.replace(/^https:\/\//, ''))}</a>` : esc(p.stranka || '-');
  const paticka = `${esc(t.stranka)}: ${stranka}<br>${esc(t.prijato)}: <span style="${NEZALOMIT}">${esc(p.prijato_praha)}</span> · ${esc(t.potvrzenka)} <span style="${NEZALOMIT}">${esc(p.id.slice(0, 12))}</span>`;
  const nahledZpravy = (zpravy[0]?.[1] || '').replace(/\s+/g, ' ').slice(0, 90);
  const html = ramec({ site, titulek: `${form.title}: ${titulek}`, preheader: [form.title, nahledZpravy].filter(Boolean).join(' · '), telo, paticka });

  const textRadek = ([k, x]: [string, string]) => `${popisek(k)}: ${x.includes('\n') ? '\n' + x : hodnota(site, form, k, x)}`;
  const text = [
    `${form.title} · ${site.title}`,
    neovereno ? t.varovaniText : '',
    '',
    ...zpravy.map(([k, x]) => `${popisek(k)}:\n${x}\n`),
    ...udaje.map(textRadek),
    '',
    ...(prilohy.length ? [`${t.prilohy} (${prilohy.length}): ${prilohy.map((f) => `${f.nazev} (${kB(f.bajtu)})`).join(', ')}`, poznamkaPriloh] : []),
    ...(p.odmitnute?.length ? [`${t.odmitnute}: ${p.odmitnute.map((x) => `${x.nazev} (${t[`soubor_${x.duvod}`]})`).join(', ')}`] : []),
    ...(technicke.length ? ['', ...technicke.map(textRadek)] : []),
    '',
    `${t.stranka}: ${p.stranka || '-'}`,
    `${t.prijato}: ${p.prijato_praha}`,
    `${t.potvrzenka}: ${p.id.slice(0, 12)}`,
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return { text, html };
}

/** Potvrzení návštěvníkovi: poděkování, co bude dál a kontakt. Žádné údaje z formuláře. */
export function obsahPotvrzeni(o: { site: Site; p: Podani; text: TextPotvrzeni; kontakt: { email: string; telefon: string } }): Obsah {
  const { site, p, text, kontakt } = o;
  const v = vzhled(site);
  const t = texty(site);
  // Kontakty jako text, ne mailto/tel odkazy (v Outlooku na počítači otevíraly prázdný prohlížeč).
  const kontaktText = (t: string) => `<strong style="${NEZALOMIT}">${esc(t)}</strong>`;
  const odstavec = (html: string) => `<p style="margin:0 0 12px;${BUNKA};font-size:15px;line-height:24px;color:#1d2433">${html}</p>`;
  const potvrzenka = p.id.slice(0, 12);
  const telo =
    `<tr><td style="padding:26px 28px 6px;${BUNKA}"><h1 style="margin:0 0 14px;${BUNKA};font-size:22px;line-height:29px;font-weight:bold;color:#1d2433">${esc(text.nadpis)}</h1>` +
    odstavec(esc(t.pozdrav)) + text.odstavce.map((x) => odstavec(esc(x))).join('') + `</td></tr>` +
    `<tr><td style="padding:6px 28px 24px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate"><tr>` +
    `<td bgcolor="${v.plocha}" style="background:${v.plocha};border-left:4px solid ${v.akcent};border-radius:0 ${Math.min(v.roh, 14)}px ${Math.min(v.roh, 14)}px 0;padding:14px 18px;${BUNKA};font-size:15px;line-height:24px;color:#1d2433">` +
    `${esc(t.zmena)}<br>${esc(t.napiste)} ${kontaktText(kontakt.email)}<br>${esc(t.zavolejte)} ${kontaktText(kontakt.telefon)}.</td></tr></table></td></tr>` +
    `<tr><td style="padding:0 28px 24px;${BUNKA};font-size:15px;line-height:24px;color:#1d2433">${esc(t.podpis)}<br>${esc(site.title)}</td></tr>`;
  const paticka =
    `${esc(t.potvrzeni)} ${esc(site.hosts[0])}. ${esc(t.potvrzenka)}: <span style="${NEZALOMIT}">${esc(potvrzenka)}</span>.<br>` +
    `${esc(t.omyl)} ${esc(kontakt.email)}.`;
  const html = ramec({ site, titulek: text.predmet, preheader: text.odstavce.join(' '), telo, paticka });
  const txt = [
    text.nadpis, '', t.pozdrav, '', ...text.odstavce, '',
    t.zmena, `${t.email}: ${kontakt.email}`, `${t.telefon}: ${kontakt.telefon}`, '',
    t.podpis, site.title, '',
    `${t.potvrzeni} ${site.hosts[0]}. ${t.potvrzenka}: ${potvrzenka}.`,
    `${t.omyl} ${kontakt.email}.`,
  ].join('\n');
  return { text: txt, html };
}

export interface RadekSouhrnu { cas: string; formular: string; jmeno: string; odesilatel: string; stav: string; poznamky: string[]; zprava: string }
export interface WebSouhrnu { site: Site; tabulka?: string; overena: number; neoverena: number; podezrela: number; limit: number; radky: RadekSouhrnu[] }

/** Ranní souhrn jednoho webu jako HTML (textová verze zůstává v souhrn.ts). */
export function htmlSouhrnu(den: string, w: WebSouhrnu) {
  const t = texty(w.site);
  const dlazdice = (cislo: number, popis: string, barva = '#1d2433') =>
    `<td width="25%" valign="top" align="center" style="width:25%;padding:12px 10px;border:1px solid #e3e7ed;border-radius:6px;text-align:center;${PISMO};font-size:12px;line-height:17px;color:#667085"><span style="font-size:22px;line-height:28px;font-weight:bold;color:${barva};${NEZALOMIT}">${cislo}</span><br>${esc(popis)}</td>`;
  const mezera = '<td width="8" style="width:8px;font-size:0;line-height:0">&nbsp;</td>';
  const radky = w.radky
    .map(
      (r) =>
        `<tr><td valign="top" width="52" style="width:52px;padding:10px 10px 10px 0;border-top:1px solid #edf0f4;${BUNKA};font-size:13px;line-height:21px;color:#667085;${NEZALOMIT}">${esc(r.cas)}</td>` +
        `<td valign="top" style="padding:10px 0;border-top:1px solid #edf0f4;${BUNKA};font-size:14px;line-height:21px;color:#1d2433;overflow-wrap:anywhere;word-break:break-word">` +
        `<strong>${esc(r.jmeno || '-')}</strong> <span style="color:#667085">${esc(r.odesilatel || '')}</span><br>` +
        `<span style="font-size:12px;color:#667085">${esc(r.formular)} · ${esc(r.stav)}${r.poznamky.map((x) => ' · ' + esc(x)).join('')}</span>` +
        (r.zprava ? `<br><span style="font-size:13px;color:#475467">${esc(r.zprava)}</span>` : '') +
        `</td></tr>`,
    )
    .join('');
  const telo =
    `<tr><td style="padding:24px 28px 16px;${BUNKA}"><p style="margin:0 0 6px;${BUNKA};font-size:13px;line-height:19px;color:#667085">${esc(t.souhrnNadpis)}</p><h1 style="margin:0;${BUNKA};font-size:22px;line-height:29px;color:#1d2433">${esc(t.souhrnZa)} ${esc(den)}</h1></td></tr>` +
    `<tr><td style="padding:0 28px 20px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>` +
    dlazdice(w.overena, t.overena) + mezera + dlazdice(w.neoverena, t.neoverena, w.neoverena ? '#b54708' : '#1d2433') + mezera +
    dlazdice(w.podezrela, t.podezrela, w.podezrela ? '#b42318' : '#1d2433') + mezera + dlazdice(w.limit, t.bezEmailu) +
    `</tr></table></td></tr>` +
    (w.tabulka ? `<tr><td style="padding:0 28px 16px;${BUNKA};font-size:13px;line-height:19px;color:#475467">${esc(w.tabulka)}</td></tr>` : '') +
    (radky ? sekce(t.podani, tabulka(radky)) : '');
  return ramec({ site: w.site, titulek: `${w.site.title}: ${t.souhrn} ${den}`, preheader: `${t.overena} ${w.overena}, ${t.neoverena} ${w.neoverena}, ${t.podezrela} ${w.podezrela}`, telo, paticka: esc(t.souhrnPaticka) });
}
