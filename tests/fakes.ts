// Falešné R2, D1 (node:sqlite), pošta a Turnstile pro testy brány A.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sites } from '../priklad';
import type { Site } from '../src/jadro/typy';
import { deps, handle } from '../src/beh/worker';
import type { Env } from '../src/mail';

export interface Ulozeny { body: unknown; customMetadata: Record<string, string>; contentType?: string; etag?: string }
export class FakeR2 {
  data = new Map<string, Ulozeny>();
  private verze = 0;
  pageSize = 1000;
  putMode: 'ok' | 'error' | 'hang' = 'ok';
  /** Úplný výpadek R2: selže každá operace. */
  vypadek = false;
  private dostupne() {
    if (this.vypadek) throw new Error('R2 nedostupné (test)');
  }
  async head(key: string) {
    this.dostupne();
    return this.data.has(key) ? this.obj(key) : null;
  }
  async delete(key: string | string[]) {
    this.dostupne();
    for (const k of [key].flat()) this.data.delete(k);
  }
  async put(key: string, body: unknown, opts: R2PutOptions = {}) {
    this.dostupne();
    if (this.putMode === 'error') throw new Error('R2 put selhal');
    if (this.putMode === 'hang') return new Promise<never>(() => {});
    const only = opts.onlyIf as R2Conditional | undefined;
    if (only?.etagDoesNotMatch === '*' && this.data.has(key)) return null;
    if (only?.etagMatches !== undefined && (!this.data.has(key) || this.obj(key).etag !== only.etagMatches)) return null;
    const contentType = (opts.httpMetadata as R2HTTPMetadata | undefined)?.contentType;
    this.data.set(key, { body, contentType, customMetadata: { ...((opts.customMetadata as Record<string, string>) || {}) }, etag: String(++this.verze) });
    return this.obj(key);
  }
  async list(o: R2ListOptions = {}) {
    this.dostupne();
    if (!(o.include || []).includes('customMetadata')) throw new Error('výpis bez metadat');
    const keys = [...this.data.keys()].filter((k) => k.startsWith(o.prefix || '') && k > (o.startAfter || '')).sort();
    const start = o.cursor ? Number(o.cursor) : 0;
    const size = Math.min(o.limit || 1000, this.pageSize);
    const page = keys.slice(start, start + size);
    const truncated = start + size < keys.length;
    return { objects: page.map((k) => this.obj(k)), truncated, cursor: truncated ? String(start + size) : undefined, delimitedPrefixes: [] };
  }
  async get(key: string) {
    this.dostupne();
    if (!this.data.has(key)) return null;
    const { body } = this.data.get(key)!;
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : Uint8Array.from(body as Uint8Array);
    return { ...this.obj(key), size: bytes.byteLength, arrayBuffer: async () => Uint8Array.from(bytes).buffer };
  }
  obj(key: string) {
    const { body, customMetadata, etag } = this.data.get(key)!;
    const size = typeof body === 'string' ? new TextEncoder().encode(body).length : (body as Uint8Array).byteLength;
    return { key, customMetadata, size, etag: etag ?? 'seed' } as R2Object;
  }
  keys(prefix = '') {
    return [...this.data.keys()].filter((k) => k.startsWith(prefix));
  }
  json(key: string) {
    return JSON.parse(this.data.get(key)!.body as string);
  }
}

/** D1 nad node:sqlite se stejnou migrací jako produkce. Podporuje jen to, co brána používá. */
export class FakeD1 {
  db = new DatabaseSync(':memory:');
  vypadek = false;
  constructor(migrace = 'migrations/0001_zaloha.sql') {
    this.db.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', migrace), 'utf8'));
  }
  async batch(prikazy: ReturnType<FakeD1['prepare']>[]) {
    if (this.vypadek) throw new Error('D1 nedostupná (test)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Bez await uvnitř transakce. Souběžné dávky SQLite odbaví postupně.
      const vysledky = prikazy.map((p) => p.proved());
      this.db.exec('COMMIT');
      return vysledky;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  prepare(sql: string) {
    const d1 = this;
    const prikaz = (args: unknown[]) => ({
      bind: (...a: unknown[]) => prikaz(a),
      proved() {
        const results = d1.db.prepare(sql).all(...(args as never[]));
        return { success: true, results };
      },
      async run() {
        if (d1.vypadek) throw new Error('D1 nedostupná (test)');
        const r = d1.db.prepare(sql).run(...(args as never[]));
        return { success: true, meta: { changes: Number(r.changes) } };
      },
      async first<T>() {
        if (d1.vypadek) throw new Error('D1 nedostupná (test)');
        return (d1.db.prepare(sql).get(...(args as never[])) as T | undefined) ?? null;
      },
      async all<T>() {
        if (d1.vypadek) throw new Error('D1 nedostupná (test)');
        return { success: true, results: d1.db.prepare(sql).all(...(args as never[])) as T[] };
      },
    });
    return prikaz([]);
  }
  radky(where = '1 = 1') {
    return this.db.prepare(`SELECT * FROM zaloha WHERE ${where} ORDER BY rowid`).all() as Record<string, unknown>[];
  }
}

export interface Zprava {
  from: string | { email: string; name: string }; to: string[]; subject: string; text: string; html?: string; replyTo?: string | { email: string; name: string };
  attachments?: { content: Uint8Array; filename: string; type: string; disposition: string }[];
}
export class FakeEmail {
  sent: Zprava[] = [];
  fail = false;
  /** Jen e-maily týmu a správci (bez potvrzení návštěvníkovi, v testech vždy test@example.com). */
  get tymu() {
    return this.sent.filter((m) => !m.to.includes('test@example.com'));
  }
  async send(m: Zprava) {
    if (this.fail) throw Object.assign(new Error('pošta selhala'), { code: 'E_DELIVERY_FAILED' });
    this.sent.push(m);
    return { messageId: 'm' + this.sent.length };
  }
}

export type TsMode = 'ok' | 'invalid' | 'down' | 'hang';
export const GS_URL = 'https://script.google.com/macros/s/TEST-nasazeni-000000000000000000/exec';
export const GS_HMAC = 'TEST-klic-' + '0123456789abcdef'.repeat(2);
/** `ok` zapíše, `down` síťová chyba, `http500` chyba serveru, `podpis` a `odmitne` odpověď skriptu s chybou. */
export type GsMode = 'ok' | 'down' | 'http500' | 'podpis' | 'odmitne';
export function prostredi(opts: { ts?: TsMode; now?: number; sites?: Site[]; zaloha?: boolean; tabulka?: boolean | { url?: string; hmac?: string } } = {}) {
  const bucket = new FakeR2();
  const email = new FakeEmail();
  const d1 = new FakeD1();
  const env = { BUCKET: bucket, EMAIL: email, ...(opts.zaloha ? { ZALOHA: d1 } : {}), MAIL_FROM: 'formulare@test.invalid', ADMIN_TO: 'admin@example.com', TS_PRIKLAD: 'TEST',
    ...(opts.tabulka ? { GS_SKOLA_URL: (opts.tabulka === true ? undefined : opts.tabulka.url) ?? GS_URL, GS_SKOLA_HMAC: (opts.tabulka === true ? undefined : opts.tabulka.hmac) ?? GS_HMAC } : {}) } as unknown as Env;
  const stav = { ts: opts.ts || 'ok', now: opts.now ?? Date.parse('2026-11-28T10:00:00Z'), tsVolani: 0, tsHost: 'example.com', gs: 'ok' as GsMode, gsVolani: [] as { url: string; data: string; podpis: string; init: RequestInit }[], gsRadky: [] as string[] };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  const fetchFake = (async (_url: string, init: RequestInit) => {
    if (!String(_url).startsWith('https://challenges.cloudflare.com/')) {
      const o = JSON.parse(String(init.body)) as { data: string; podpis: string };
      stav.gsVolani.push({ url: String(_url), data: o.data, podpis: o.podpis, init });
      if (stav.gs === 'down') throw new TypeError('network');
      if (stav.gs === 'http500') return new Response('chyba', { status: 500 });
      if (stav.gs === 'podpis') return Response.json({ ok: false, chyba: 'podpis' });
      if (stav.gs === 'odmitne') return Response.json({ ok: false, chyba: 'formular' });
      const id = (JSON.parse(o.data) as { id: string }).id;
      const novy = !stav.gsRadky.includes(id);
      if (novy) stav.gsRadky.push(id);
      return Response.json({ ok: true, zapsano: novy });
    }
    stav.tsVolani++;
    if (stav.ts === 'down') throw new TypeError('network');
    if (stav.ts === 'hang')
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'TimeoutError'))));
    const token = new URLSearchParams(init.body as URLSearchParams).get('response');
    const ok = stav.ts === 'ok' && token === 'platny';
    return Response.json(ok ? { success: true, hostname: stav.tsHost } : { success: false, 'error-codes': ['invalid-input-response'] });
  }) as unknown as typeof fetch;
  const d = { ...deps(opts.sites ?? sites), now: () => stav.now, fetch: fetchFake };
  const posli = async (req: Request) => {
    const res = await handle(req, env, ctx, d);
    await Promise.all(pending.splice(0));
    return res;
  };
  return { env, bucket, email, d1, stav, ctx, posli, fetch: fetchFake };
}

export const ID = () => crypto.randomUUID();
export function podani(o: { id?: string; origin?: string; pole?: Record<string, unknown>; turnstile?: string; web?: string; form?: string } = {}) {
  const body = {
    id: o.id ?? ID(),
    turnstile: o.turnstile ?? 'platny',
    stranka: 'https://example.com/kontakt',
    pole: o.pole ?? { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST-zpráva' },
  };
  return new Request(`https://forms.example.com/s/${o.web || 'priklad'}/${o.form || 'contact'}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: o.origin ?? 'https://example.com' },
    body: JSON.stringify(body),
  });
}

/** Naplní den objekty s metadaty (pro limity a kvótu). */
export function naplnit(bucket: FakeR2, prefix: string, n: number, meta: Record<string, string>) {
  for (let i = 0; i < n; i++)
    bucket.data.set(`${prefix}${String(i).padStart(4, '0')}-0000-4000-8000-000000000000.json`, { body: '{}', customMetadata: { ...meta } });
}

/** Registr s formulářem priklad/porucha: přílohy jen v poli `fotky`, nejvýš 3 soubory a 1 MB. */
export const REGISTR_S_PRILOHAMI: Site[] = sites.map((s) =>
  s.id !== 'priklad'
    ? s
    : {
        ...s,
        forms: {
          ...s.forms,
          porucha: {
            title: 'Hlášení poruchy',
            fields: { name: { type: 'text', required: true, max: 160 }, email: { type: 'email', required: true, max: 254 }, message: { type: 'text', required: true, max: 5000 } },
            files: { pole: ['fotky'], max: 3, mb: 1 },
          },
        },
      },
);
