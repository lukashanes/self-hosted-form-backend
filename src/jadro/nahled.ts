import type { Form } from './typy';

/** Jméno, e-mail a zpráva pro e-mail týmu a náhled v souhrnu. */
export function nahled(form: Form, pole: Record<string, string>) {
  const emailKey = Object.keys(form.fields).find((k) => form.fields[k].type === 'email');
  const jmeno = pole.name || pole.jmeno || pole.firma || '';
  const zprava =
    pole.message ??
    Object.entries(pole)
      .filter(([k]) => !['name', 'jmeno', emailKey].includes(k))
      .map(([k, v]) => `${k}: ${v}`)
      .join('; ');
  return { jmeno: bajty(radek(jmeno), 200), email: bajty(emailKey ? pole[emailKey] || '' : '', 254), zprava: bajty(radek(zprava), 400) };
}

const radek = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Ořez na nejvýš `max` bajtů UTF-8 bez rozdělení znaku. */
export function bajty(s: string, max: number) {
  const enc = new TextEncoder();
  if (enc.encode(s).byteLength <= max) return s;
  let out = '';
  let n = 0;
  for (const z of s) {
    const b = enc.encode(z).byteLength;
    if (n + b > max) break;
    out += z;
    n += b;
  }
  return out;
}
