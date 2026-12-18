import { lstatSync, readFileSync } from 'node:fs';

// Stejná kontrola při exportu i v CI. Nikdy nevypisujeme nalezenou hodnotu.
const vzory = [
  /(?<!\^)-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/,
  /\b(?:gh[pousr]_|github_pat_|glpat-|npm_|xox[baprs]-|sk-(?:live_|proj-)?)[\w-]{16,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{35}\b|\bCFAT_[\w-]{20,}/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|\bBearer[ \t]+[\w.+/=-]{12,}/i,
  /:\/\/[^/\s:@"']+:(?!TEST@)[^/\s@"']+@/i,
  /\b(?:[a-z0-9_]*(?:token|secret|password|heslo|hmac|api[_-]?key|private[_-]?key|kontrola)|TS_[A-Z0-9_]+|PRISTUP_\w+|POTVRZENI_\w+|BRANA_POTVRZENI|_authToken)["']?\s*[:=]\s*["'\x60](?!TEST(?:[-_]|["'\x60]))[^"'\x60$\r\n]{8,}["'\x60]/i,
  /(?:^\s*(?:export\s+)?|[?&])[\w-]*(?:TOKEN|SECRET|PASSWORD|HESLO|HMAC|API[_-]?KEY|KONTROLA|BRANA_POTVRZENI|TS_\w+|PRISTUP_\w+|POTVRZENI_\w+|S3_ACCESS)\s*[:=]\s*[\w+/.=-]{8,}(?:\s*$|[&#])/im,
  /\b(?:S3_ACCESS|ACCESS_KEY_ID|SECRET_ACCESS_KEY|SIGNING_KEY|KLIC|KEY)["']?\s*[:=]\s*["'\x60][\w=-]{16,}["'\x60]/i,
];

export function tajemstvi(text: string) {
  return vzory.some(v => v.test(text));
}

if (import.meta.main) {
  const cesty = readFileSync(0, 'utf8').split('\0').filter(Boolean);
  if (!cesty.length) throw Error('Chybí seznam souborů.');
  for (const cesta of cesty) {
    if (!lstatSync(cesta).isFile() || /(?:^|\/)(?:\.env(?:\..*)?|\.dev\.vars.*|.*\.(?:pem|p12|pfx|key))$/i.test(cesta) ||
      tajemstvi(cesta + '\n' + readFileSync(cesta, 'utf8'))) {
      console.error('Podezření na tajný údaj nebo odkaz v souboru č. ' + (cesty.indexOf(cesta) + 1));
      process.exitCode = 1;
    }
  }
}
