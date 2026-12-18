import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { isatty } from 'node:tty';

export function terminal(vyzva: string): Promise<string> {
  if (!isatty(0) || !isatty(1) || !process.stdin.isTTY || !process.stdout.isTTY) throw Error('terminal');
  process.stdout.write(vyzva + ' ');
  // Readline obslouží mazání i diakritiku, výstup včetně ozvěny zahodíme.
  const rl = createInterface({ input: process.stdin, terminal: true,
    output: new Writable({ write(_data, _kod, hotovo) { hotovo(); } }) });
  return new Promise<string>((resolve, reject) => {
    rl.once('SIGINT', () => reject(Error('heslo')));
    rl.once('close', () => reject(Error('heslo')));
    rl.question('', resolve);
  }).finally(() => {
    rl.close();
    process.stdout.write('\n');
  });
}

type Vstup = (vyzva: string) => Promise<string>;

export async function vytvorKlice(adresar: string, vstup: Vstup) {
  const heslo = await vstup('Nové heslo (nejméně 12 znaků)');
  if ([...heslo].length < 12) throw Error('kratke-heslo');
  if (heslo !== await vstup('Heslo znovu')) throw Error('ruzna-hesla');
  const par = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: heslo },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const soukromy = join(adresar, 'soukromy.pem');
  const volby = { flag: 'wx', mode: 0o600, flush: true };
  await writeFile(soukromy, par.privateKey, volby);
  try { await writeFile(join(adresar, 'verejny.pem'), par.publicKey, volby); }
  catch (e) { await rm(soukromy); throw e; }
}

export async function odemkni(cesta: string, vstup: Vstup) {
  const key = (await readFile(cesta, 'utf8')).trim();
  if (!/^-----BEGIN ENCRYPTED PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END ENCRYPTED PRIVATE KEY-----$/.test(key))
    throw Error('nesifrovany-klic');
  const passphrase = await vstup('Heslo k podpisovému klíči');
  if (!passphrase) throw Error('heslo');
  try { return createPrivateKey({ key, format: 'pem', type: 'pkcs8', passphrase }); }
  catch { throw Error('heslo'); }
}
