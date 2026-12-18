import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as pauza } from 'node:timers/promises';
import { Pool } from 'pg';
import { zalohuj } from '../../nastroje/zalohuj';
import { platnyEmail } from '../jadro/potvrzeni';
import { ChybaNastaveni, nactiWeb } from '../jadro/nastaveni';
import { smtp } from '../posta/smtp';
import { disk } from '../soubory/disk';
import { s3 } from '../soubory/s3';
import { migrace, overTotoznost, postgres } from '../uloziste/postgres';
import { provozDatabaze } from './databaze';
import { hlidejZalohy, nastaveniHttp, server } from './server';
import { kontrolaPg, verze } from './kontrola';

const e = process.env;
function povinne(k: string) {
  const hodnota = e[k];
  if (!hodnota) throw Error('chybi-' + k);
  return hodnota;
}

async function spust() {
  process.umask(0o077);
  if (!e.WEB_JSON) throw new ChybaNastaveni('Chybí cesta WEB_JSON k nastavení webu.');
  const site = nactiWeb(await readFile(e.WEB_JSON, 'utf8').catch(() => {
    throw new ChybaNastaveni('Soubor s nastavením webu WEB_JSON nelze přečíst.');
  }));
  const mistni = e.S3_ENDPOINT ? undefined : disk(povinne('SOUBORY'));
  const soubory = mistni ?? s3({
    endpoint: povinne('S3_ENDPOINT'), bucket: povinne('S3_BUCKET'), region: povinne('S3_REGION'),
    access: povinne('S3_ACCESS'), secret: povinne('S3_SECRET'),
  });
  const db = new Pool({ host: povinne('PGHOST'), database: povinne('PGDATABASE'), user: povinne('PGUSER'),
    password: povinne('PGPASSWORD'), connectionTimeoutMillis: 4000, statement_timeout: 10000, query_timeout: 15000 });
  db.on('error', () => console.warn('chyba-spojeni'));
  try {
    if (process.argv[2] === 'zaloha') {
      const adresar = povinne('ZALOHY');
      if (process.argv[3] === 'jednou') return await zalohuj(db, soubory, site.id, adresar);
      for (;;) {
        await zalohuj(db, soubory, site.id, adresar).catch(() => console.error('zaloha-selhala'));
        await pauza(3_600_000);
      }
    }
    const http = { proxy: e.DUVERYHODNA_PROXY, limit: e.LIMIT_IP ? Number(e.LIMIT_IP) : undefined };
    if (process.argv[2] === 'zkouska') {
      if (process.argv[3] !== site.id || process.argv[4] !== verze) throw Error('jina-brana');
      nastaveniHttp(site, http);
      await overTotoznost(db, soubory, site.id);
      console.log('zkouska-ok');
      return;
    }
    const EMAIL = smtp({ host: povinne('SMTP_HOST'), port: Number(e.SMTP_PORT || 465),
      user: povinne('SMTP_USER'), password: povinne('SMTP_PASSWORD') });
    const ADMIN_TO = povinne('ADMIN_TO');
    if (!platnyEmail(ADMIN_TO)) throw Error('adresa-spravce');
    const zalohy = e.HLIDAT_ZALOHY === '1' ? povinne('ZALOHY') : undefined;
    const klic = site.tabulka?.klic;
    const env = { BUCKET: soubory, EMAIL, ADMIN_TO, ['GS_' + klic + '_URL']: e.GS_URL, ['GS_' + klic + '_HMAC']: e.GS_HMAC };
    await migrace(db, soubory, site.id);
    const provoz = provozDatabaze(postgres(db, soubory, site), site, env, fetch, Date.now);
    let dalsiUklid = 0;
    async function cron() {
      await provoz.cron('server');
      const ted = Date.now();
      await hlidejZalohy(zalohy, env, site, ted);
      if (mistni && ted >= dalsiUklid) {
        await mistni.uklidDocasne(ted);
        dalsiUklid = ted + 86_400_000;
      }
    }
    const s = server(site, { prijmi: provoz.prijmi, cron }, {
      ...http,
      kontrola: req => kontrolaPg(req, site.id, e.KONTROLA, db),
    });
    try {
      s.http.listen(Number(e.PORT || 8080), e.HOST || '127.0.0.1');
      await once(s.http, 'listening');
      await new Promise<void>(r => {
        process.once('SIGINT', () => r());
        process.once('SIGTERM', () => r());
      });
    } finally { await s.ukonci(); }
  } finally { await db.end(); }
}

spust().catch(e => {
  console.error(e instanceof ChybaNastaveni ? e.message : 'Spuštění nebo běh brány selhal. Zkontrolujte nastavení, přístup k datům a totožnost webu.');
  process.exitCode = 1;
});
