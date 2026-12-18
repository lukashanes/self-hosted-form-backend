import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

export const otisk = (s: string) => createHash('sha256').update(s).digest('hex');
export const jeVerze = (s: string) => typeof s === 'string' && /^\d{1,8}\.\d{1,8}\.\d{1,8}(-[a-z0-9.-]{1,32})?$/.test(s);
const slozky = ['migrations', 'migrations-postgres', 'migrations-web'];
type Soubory = Record<string, string>;
export interface Balik {
  manifest: { verze: string; zmeny: string; testy: string; otisky: Soubory };
  soubory: Soubory;
}

function zkontroluj(b: Balik) {
  const { verze, zmeny, testy, otisky } = b.manifest;
  if (!jeVerze(verze) || ![zmeny, testy].every(s => typeof s === 'string' && s.trim() && !/[\x00-\x1f\x7f]/.test(s)) ||
    Object.keys(b.soubory).length !== Object.keys(otisky).length) throw Error('manifest');
  for (const cesta of ['worker.mjs', 'server.mjs', 'migrations/0001_zaloha.sql',
    'migrations-web/0001_podani.sql', 'migrations-postgres/0001_podani.sql'])
    if (!Object.hasOwn(b.soubory, cesta)) throw Error('chybi-soubor');
  for (const [cesta, text] of Object.entries(b.soubory)) {
    if (!/^(?:worker\.mjs|server\.mjs|migrations(?:-postgres|-web)?\/\d{4}_[a-z0-9_]+\.sql)$/.test(cesta) ||
      !text || typeof text !== 'string' || otisk(text) !== otisky[cesta]) throw Error('soubor-vydani');
    // Další automatické migrace omezujeme na opakovatelné přidání obyčejného indexu.
    if (cesta.endsWith('.sql') && !cesta.includes('/0001_') &&
      !/^CREATE INDEX IF NOT EXISTS \w+ ON \w+\(\w+(?:, *\w+)*\);$/i.test(text.trim())) throw Error('nepodporovana-migrace');
  }
  return b;
}

export function balik(data: string, plan: { verze: string; otisk: string }) {
  if (otisk(data) !== plan.otisk) throw Error('otisk-baliku');
  const b = zkontroluj(JSON.parse(data));
  if (b.manifest.verze !== plan.verze) throw Error('verze-baliku');
  return b;
}

export async function sestav(verze: string, zmeny: string, testy: string) {
  if (!jeVerze(verze)) throw Error('verze');
  const { build } = await import('esbuild');
  const soubory: Soubory = {};
  for (const server of [false, true]) {
    const vysledek = await build({
      entryPoints: [server ? 'src/beh/spust.ts' : 'src/beh/vydani.ts'],
      bundle: true, write: false, format: 'esm', platform: server ? 'node' : 'browser',
      external: server ? ['pg'] : [], target: 'es2022', charset: 'utf8',
      define: { VERZE_BRANY: JSON.stringify(verze) }, legalComments: 'none',
    });
    soubory[server ? 'server.mjs' : 'worker.mjs'] = vysledek.outputFiles[0].text.replaceAll('\r\n', '\n');
  }
  for (const dir of slozky) {
    for (const soubor of (await readdir(dir)).filter(s => s.endsWith('.sql')).sort()) {
      const cesta = dir + '/' + soubor;
      soubory[cesta] = (await readFile(cesta, 'utf8')).replaceAll('\r\n', '\n');
    }
  }
  const otisky = Object.fromEntries(Object.entries(soubory).map(([k, v]) => [k, otisk(v)]));
  return JSON.stringify(zkontroluj({ manifest: { verze, zmeny, testy, otisky }, soubory }));
}
