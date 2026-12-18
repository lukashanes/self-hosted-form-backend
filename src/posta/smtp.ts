import { once } from 'node:events';
import tls from 'node:tls';
import type { Adresa, Zprava } from '../beh/env';
import { platnyEmail } from '../jadro/potvrzeni';
import { TYPY } from '../jadro/prilohy';

interface Nastaveni { host: string; port: number; user: string; password: string }
const radek = '\r\n';
function cisty(s: string) {
  if (!s || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(s)) throw Error('smtp-hlavicka');
  return s;
}

function adresa(a: Adresa) {
  const email = typeof a === 'string' ? a : a.email;
  if (!platnyEmail(cisty(email))) throw Error('smtp-adresa');
  return email;
}

// RFC 2047, jedno slovo do 75 znaků. Nedělíme bajty jednoho znaku.
function slova(s: string) {
  const casti: string[] = [];
  let cast = '';
  for (const znak of cisty(s)) {
    if (Buffer.byteLength(cast + znak) > 42) { casti.push(cast); cast = ''; }
    cast += znak;
  }
  return [...casti, cast].map(x => '=?UTF-8?B?' + Buffer.from(x).toString('base64') + '?=').join('\r\n ');
}
const schranka = (a: Adresa) => typeof a === 'string' ? adresa(a) : slova(a.name) + ' <' + adresa(a) + '>';

function nazev(s: string) {
  const kody = [...Buffer.from(cisty(s))].map(b => /[a-zA-Z0-9._-]/.test(String.fromCharCode(b))
    ? String.fromCharCode(b) : '%' + b.toString(16).padStart(2, '0').toUpperCase());
  const casti: string[] = [];
  let cast = '';
  for (const kod of kody) {
    if (cast.length + kod.length > 48) { casti.push(cast); cast = ''; }
    cast += kod;
  }
  if (!casti.length) return "filename*=UTF-8''" + cast;
  return [...casti, cast].map((x, i) => 'filename*' + i + '*=' + (i ? '' : "UTF-8''") + x).join(';\r\n ');
}

function obsah(typ: string, data: Uint8Array, soubor?: string) {
  const hlavicky = ['Content-Type: ' + typ, 'Content-Transfer-Encoding: base64'];
  if (soubor !== undefined) hlavicky.push('Content-Disposition: attachment;\r\n ' + nazev(soubor));
  const telo = Buffer.from(data).toString('base64').replace(/.{76}/g, '$&\r\n').trimEnd();
  return [...hlavicky, '', telo].join(radek);
}
function vice(typ: string, casti: string[]) {
  const hranice = 'brana-' + crypto.randomUUID();
  return ['Content-Type: multipart/' + typ + '; boundary="' + hranice + '"', '',
    ...casti.flatMap(c => ['--' + hranice, c]), '--' + hranice + '--'].join(radek);
}

export function mime(z: Zprava) {
  if (!z.to.length) throw Error('smtp-prijemce');
  const hlavicky = ['From: ' + schranka(z.from), 'To: ' + z.to.map(adresa).join(',\r\n '),
    'Date: ' + new Date().toUTCString().replace('GMT', '+0000'),
    'Message-ID: <' + crypto.randomUUID() + '@' + adresa(z.from).split('@')[1] + '>',
    'Subject: ' + slova(z.subject), 'MIME-Version: 1.0'];
  if (z.replyTo !== undefined) hlavicky.push('Reply-To: ' + schranka(z.replyTo));
  const text = (typ: string, s: string) => obsah('text/' + typ + '; charset=UTF-8', Buffer.from(s.replace(/\r\n?|\n/g, radek)));
  let telo = text('plain', z.text);
  if (z.html) telo = vice('alternative', [telo, text('html', z.html)]);
  if (z.attachments?.length) telo = vice('mixed', [telo, ...z.attachments.map(f => {
    if (!Object.values<string>(TYPY).includes(f.type)) throw Error('smtp-typ');
    return obsah(f.type, f.content, f.filename);
  })]);
  return [...hlavicky, telo, ''].join(radek);
}

// Jen přímé TLS a AUTH PLAIN. Nepřijímáme odpovědi na dosud neodeslané příkazy.
export function smtp(n: Nastaveni) {
  if (!n.host || !Number.isInteger(n.port) || n.port < 1 || n.port > 65535 ||
    !n.user || !n.password || /[\0\r\n]/.test(n.user + n.password)) throw Error('smtp-nastaveni');
  return { async send(z: Zprava) {
    const data = mime(z), od = adresa(z.from), komu = z.to.map(adresa);
    const socket = tls.connect({ host: n.host, port: n.port, servername: n.host, minVersion: 'TLSv1.2', rejectUnauthorized: true });
    const limit = setTimeout(() => socket.destroy(new Error('smtp-cas')), 12_000);
    try {
      await once(socket, 'secureConnect');
      if (!socket.authorized) throw Error('smtp-certifikat');
      const proud = socket[Symbol.asyncIterator]();
      async function odpoved(kody: number[], prikaz?: string) {
        if (prikaz) socket.write(prikaz + radek);
        let text = '';
        for (;;) {
          const { value, done } = await proud.next();
          if (done) throw Error('smtp-konec');
          text += value.toString('latin1');
          if (text.length > 16384) throw Error('smtp-delka');
          if (!text.endsWith(radek)) continue;
          const radky = text.slice(0, -2).split(radek);
          const kod = Number(text.slice(0, 3));
          if (!kody.includes(kod) || radky.some((r, i) => r.length > 510 || !/^\d{3}([ -][^\r\n]*)?$/.test(r) ||
            Number(r.slice(0, 3)) !== kod || (i < radky.length - 1 && r[3] !== '-'))) throw Error('smtp-odpoved');
          if (radky.at(-1)![3] !== '-') return radky;
        }
      }
      await odpoved([220]);
      const ehlo = await odpoved([250], 'EHLO ' + od.split('@')[1]);
      if (!ehlo.some(r => /^250[ -]AUTH +/i.test(r) && r.toUpperCase().split(/ +/).includes('PLAIN'))) throw Error('smtp-auth');
      await odpoved([235], 'AUTH PLAIN ' + Buffer.from('\0' + n.user + '\0' + n.password).toString('base64'));
      await odpoved([250], 'MAIL FROM:<' + od + '>');
      for (const email of komu) await odpoved([250, 251], 'RCPT TO:<' + email + '>');
      await odpoved([354], 'DATA');
      await odpoved([250], data.replace(/^\./gm, '..') + '.');
      socket.end('QUIT\r\n');
    } finally { clearTimeout(limit); socket.destroy(); }
  } };
}
