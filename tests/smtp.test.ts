import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { afterEach, expect, it, vi } from 'vitest';
import { mime, smtp } from '../src/posta/smtp';

const zprava = {
  from: { email: 'test@example.com', name: 'TEST-Český tým' }, to: ['tym@example.com'], replyTo: 'navstevnik@example.com',
  subject: 'TEST-Příliš žluťoučký kůň '.repeat(5), text: 'TEST-řádek\n.\nTEST-konec', html: '<b>TEST-č</b>',
  attachments: [{ filename: 'TEST-číslo 1.pdf', content: Uint8Array.of(0, 1, 255), type: 'application/pdf', disposition: 'attachment' as const }],
};

it('MIME zachová vícebajtové znaky i přílohu a nikde nevloží samotnou tečku', () => {
  const data = mime(zprava);
  expect(data).not.toMatch(/[^\x00-\x7f]|(?<!\r)\n|\r(?!\n)|\r\n\.\r\n/);
  const predmet = data.match(/Subject: ([^\r]+(?:\r\n [^\r]+)*)/)![1];
  const slova = [...predmet.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)];
  expect(slova.every(x => x[0].length <= 75)).toBe(true);
  expect(slova.map(x => Buffer.from(x[1], 'base64').toString()).join('')).toBe(zprava.subject);
  expect(data).toContain("filename*=UTF-8''TEST-%C4%8D%C3%ADslo%201.pdf");
  expect(data).toContain('\r\nAAH/\r\n');
  expect(data).toContain(Buffer.from('TEST-řádek\r\n.\r\nTEST-konec').toString('base64'));
  expect(data).toContain('multipart/alternative');
  expect(data).toContain('multipart/mixed');
});

it('žádná adresa, název, typ ani předmět nemohou vložit další hlavičku', () => {
  const utok = 'test@example.com\r\nBcc: test@example.com';
  for (const zmena of [{ from: utok }, { replyTo: utok }, { to: [utok] }, { subject: utok },
    { from: { email: 'test@example.com', name: utok } },
    { attachments: [{ ...zprava.attachments[0], filename: utok }] },
    { attachments: [{ ...zprava.attachments[0], type: utok }] }])
    expect(() => mime({ ...zprava, ...zmena })).toThrow();
});

afterEach(() => { vi.restoreAllMocks(); });
function spojeni(authorized: boolean, konec: string) {
  const prikazy: string[] = [];
  const odpovedi = ['250-TEST\r\n250 AUTH PLAIN', '235 OK', '250 OK', '250 OK', '354 data', konec];
  const kanal = Object.assign(new Duplex({
    read() {},
    write(chunk, _, cb) {
      prikazy.push(chunk.toString());
      const odpoved = odpovedi.shift();
      if (odpoved) this.push(odpoved + '\r\n');
      cb();
    },
  }), { authorized });
  vi.spyOn(tls, 'connect').mockImplementation((volby: unknown) => {
    expect(volby).toMatchObject({ servername: 'smtp.example.com', rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    queueMicrotask(() => { kanal.emit('secureConnect'); kanal.push('220 TEST\r\n'); });
    return kanal as unknown as tls.TLSSocket;
  });
  return prikazy;
}
const posta = smtp({ host: 'smtp.example.com', port: 465, user: 'TEST', password: 'TEST-heslo' });
it('bez platného certifikátu nepředá ani přihlášení', async () => {
  const prikazy = spojeni(false, '250 OK');
  await expect(posta.send(zprava)).rejects.toThrow();
  expect(prikazy).toEqual([]);
});
it.each([true, false])('výsledek určuje až odpověď po DATA (%s)', async ok => {
  const prikazy = spojeni(true, ok ? '250 OK' : '550 TEST-chyba');
  const pokus = posta.send(zprava);
  if (ok) await pokus;
  else await expect(pokus).rejects.toThrow();
  expect(prikazy[1]).toMatch(/^AUTH PLAIN /);
  expect(prikazy[2]).toBe('MAIL FROM:<test@example.com>\r\n');
  expect(prikazy[5]).toMatch(/\r\n\.\r\n$/);
});
