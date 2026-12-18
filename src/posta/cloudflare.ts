import { dopln, texty } from '../jadro/texty';
import type { Provoz, Adresa, PrilohaEmailu } from '../beh/env';
import type { Form, Site, Podani } from '../jadro/typy';
import { verejnaStranka } from '../jadro/vstup';
import { platnyEmail } from '../jadro/potvrzeni';
import { sLhutou } from '../jadro/cas';
import { nahled } from '../jadro/nahled';
import { nactiPrilohu } from '../soubory/r2';
import { obsahTymu, type Obsah } from './sablona';

export { platnyEmail };

/** Adresa se jménem pro hlavičku: jméno bez řídicích znaků a uvozovek, nejvýš 80 znaků. */
export const sJmenem = (email: string, jmeno: string): EmailAddress => {
  const name = jmeno.replace(/[\x00-\x1F\x7F"<>\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return { email, name: name || email };
};

/** Odeslání přes vazbu Cloudflare Email Sending. Chyba se jen zaloguje, nic se neopakuje.
 * Obsah je prostý text, nebo text a HTML (poštovní program ukáže HTML, text je náhradní verze). */
export async function posli(env: Provoz, from: Adresa, to: string[], subject: string, obsah: string | Obsah, replyTo?: Adresa, attachments: PrilohaEmailu[] = []) {
  const telo = typeof obsah === 'string' ? { text: obsah } : { text: obsah.text, html: obsah.html };
  // Předmět nikdy s řídicími znaky ani zalomením (pole formuláře mohou být víceřádková).
  const predmet = subject.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  try {
    await env.EMAIL.send({ from, to, subject: predmet, ...telo, ...(replyTo ? { replyTo } : {}), ...(attachments.length ? { attachments } : {}) });
    return true;
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    console.warn('email-selhal', typeof code === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(code) ? code : 'neznamy');
    return false;
  }
}

/** Jedno upozornění denně: značka v R2 jen pokud ještě neexistuje. */
export async function upozorni(env: Provoz, from: string, znacka: string, subject: string, text: string) {
  try {
    const nova = await env.BUCKET.put(znacka, new Date().toISOString(), { onlyIf: { etagDoesNotMatch: '*' } });
    if (nova && !await posli(env, from, [env.ADMIN_TO], subject, text)) await env.BUCKET.delete(znacka);
  } catch {
    console.warn('upozorneni-selhalo');
  }
}

/** E-mail týmu (HTML s textovou verzí). Přílohy jen u ověřeného podání, jinak jen zmínka, že jsou uložené. */
export async function emailTymu(env: Provoz, site: Site, form: Form, p: Podani, priChybePriloh: 'bez-priloh' | 'opakovat' = 'bez-priloh', signal?: AbortSignal, prilohy?: (ma: boolean) => void) {
  let prilozit: PrilohaEmailu[] = [];
  if (p.stav === 'overeno' && p.prilohy?.length) {
    try {
      // Z patnácti sekund na úkol musí zbýt čas i na odeslání samotného textu.
      prilozit = await sLhutou(Promise.all(p.prilohy.map(async (f): Promise<PrilohaEmailu> => {
        return { content: await nactiPrilohu(env.BUCKET, f), filename: f.nazev, type: f.typ, disposition: 'attachment' };
      })), 10_000);
    } catch {
      console.warn('email-prilohy-cteni-selhalo', site.id);
      if (priChybePriloh === 'opakovat') return false;
    }
  }
  const n = nahled(form, p.pole);
  const t = texty(site);
  const hodnoty = { web: site.title, formular: form.title, kontakt: n.jmeno || n.email || p.id.slice(0, 12) };
  const subject = (p.stav === 'neovereno' ? '[' + t.neovereno + '] ' : '') + dopln(t.predmet, hodnoty);
  const obsah = obsahTymu({ site, form, p: { ...p, stranka: verejnaStranka(p.stranka) }, jmeno: n.jmeno, email: platnyEmail(n.email) ? n.email : '', prilozeno: prilozit.length > 0, adminTo: env.ADMIN_TO });
  const odpoved = platnyEmail(n.email) ? (n.jmeno ? sJmenem(n.email, n.jmeno) : n.email) : undefined;
  prilohy?.(prilozit.length > 0);
  if (signal?.aborted) return false;
  return posli(env, sJmenem(site.from, dopln(t.odesilatel, hodnoty)), [site.team, ...(site.kopie || [])], subject, obsah, odpoved, prilozit);
}
