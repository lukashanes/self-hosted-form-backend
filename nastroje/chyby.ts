import { DatabaseSync } from 'node:sqlite';

// Výjimky knihoven, cesty a odpovědi služeb se do výstupu nikdy nekopírují.
const kody = new Set(`argumenty prikaz verze zmeny testy manifest chybi-soubor soubor-vydani nepodporovana-migrace
otisk-baliku verze-baliku chybi-nastaveni chybi-zapis cislo jiny-plan jiny-seznam chybi-potvrzeni platnost
zmeneny-nahled podpis klic terminal heslo kratke-heslo ruzna-hesla nesifrovany-klic brana-podpis
schema registr neplatna-brana cloudflare druh duplicitni-cil otisky-bran plan jiny-server
schranka cteni-schranky zapis-schranky klic-potvrzeni potvrzeni-serveru chybi-balik chybi-server
kontrola stara-odpoved prosle-schvaleni poradi-nebo-rozpracovany-beh puvodni-verze cizi-zmena
kontrola-5xx kontrola-429 kontrola-verze zkouska-workeru
navrat-neoveren server odkaz-mimo-verze jiny-web cizi-verze cloudflare-http cloudflare-api d1
probiha-nasazeni vazby jina-d1 fronta zaloha nova-verze neoverena-verze zkouska-serveru proces-skoncil
spojeni-odmitnuto selhani-serveru zaloha-seznamu soubor-existuje soubor-chybi pristup sit casovy-limit
otisky-ci spravci-ci neznama`.split(/\s+/));

export interface Chyba { web: string; krok: string; kod: string }

export function kodChyby(e: unknown) {
  if (e instanceof Error && kody.has(e.message)) return e.message;
  const kod = (e as NodeJS.ErrnoException)?.code ?? (e as { cause?: NodeJS.ErrnoException })?.cause?.code;
  switch (kod) {
    case 'ECONNREFUSED': return 'spojeni-odmitnuto';
    case 'EEXIST': return 'soubor-existuje';
    case 'ENOENT': return 'soubor-chybi';
    case 'EACCES': case 'EPERM': return 'pristup';
    case 'ENOTFOUND': case 'ECONNRESET': return 'sit';
    case 'ETIMEDOUT': return 'casovy-limit';
  }
  return e instanceof Error && e.name === 'TimeoutError' ? 'casovy-limit' : 'neznama';
}

export function zaznam(denik: string, chyba: Chyba) {
  try {
    const db = new DatabaseSync(denik);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS chyby (cas INTEGER, web TEXT, krok TEXT, kod TEXT)');
      db.prepare('INSERT INTO chyby VALUES (?, ?, ?, ?)').run(Date.now(), chyba.web, chyba.krok, chyba.kod);
    } finally { db.close(); }
    return true;
  } catch { return false; }
}
