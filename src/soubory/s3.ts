import { createHash, createHmac } from 'node:crypto';
import type { Objekt, Soubory } from './rozhrani';

interface Nastaveni { endpoint: string; bucket: string; region: string; access: string; secret: string }
const sha = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex');
const hmac = (k: string | Buffer, x: string) => createHmac('sha256', k).update(x).digest();
const koduj = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const platny = (s: string) => s.split('/').every(k => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(k));

function objekt(key: string, h: Headers): Objekt {
  const etag = h.get('etag')?.replace(/^"|"$/g, '');
  if (!etag || !/^[a-zA-Z0-9_-]+$/.test(etag)) throw Error('s3-etag');
  const meta = h.get('x-amz-meta-brana');
  return { key, etag, size: Number(h.get('content-length')), uploaded: new Date(h.get('last-modified') || ''),
    customMetadata: meta ? JSON.parse(Buffer.from(meta, 'base64url').toString('utf8')) : {} };
}

// ListObjectsV2 vrací jednoduché prvky. Klíče brány jsou jen ASCII, kurzor je neprůhledný.
function prvek(xml: string, nazev: string) {
  const s = new RegExp('<' + nazev + '>([^<]*)</' + nazev + '>').exec(xml)?.[1];
  if (!s) throw Error('s3-xml');
  return s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
}

export function s3(n: Nastaveni, fetcher: typeof fetch = fetch, now = Date.now): Soubory {
  const url = new URL(n.endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    !/^[a-z0-9][a-z0-9.-]+$/.test(n.bucket) || !/^[a-z0-9-]+$/.test(n.region) || !n.access || !n.secret) throw Error('s3-nastaveni');

  async function dotaz(method: string, key: string, h: Record<string, string> = {}, body?: string | Uint8Array<ArrayBuffer>,
    parametry: Record<string, string> = {}) {
    if (!platny(key) && !(method === 'GET' && !key && parametry['list-type'])) throw Error('s3-klic');
    const cesta = '/' + n.bucket + (key ? '/' + key.split('/').map(koduj).join('/') : '');
    const query = Object.keys(parametry).sort().map(k => koduj(k) + '=' + koduj(parametry[k])).join('&');
    const cas = new Date(now()).toISOString().replace(/[-:]|\.\d{3}/g, ''), den = cas.slice(0, 8);
    const oblast = den + '/' + n.region + '/s3/aws4_request';
    h.host = url.host;
    h['x-amz-date'] = cas;
    h['x-amz-content-sha256'] = sha(body ?? '');
    const klice = Object.keys(h).sort(), seznam = klice.join(';');
    const hlavicky = klice.map(k => k + ':' + h[k].trim().replace(/\s+/g, ' ') + '\n').join('');
    const kanonicky = [method, cesta, query, hlavicky, seznam, h['x-amz-content-sha256']].join('\n');
    const klic = hmac(hmac(hmac(hmac('AWS4' + n.secret, den), n.region), 's3'), 'aws4_request');
    const podpis = hmac(klic, ['AWS4-HMAC-SHA256', cas, oblast, sha(kanonicky)].join('\n')).toString('hex');
    h.authorization = 'AWS4-HMAC-SHA256 Credential=' + n.access + '/' + oblast + ', SignedHeaders=' + seznam + ', Signature=' + podpis;
    const r = await fetcher(url.origin + cesta + (query ? '?' + query : ''), {
      method, headers: h, body, redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      await r.body?.cancel();
      if ((r.status === 404 && key && method !== 'PUT') || (r.status === 412 && method === 'PUT')) return null;
      throw Error('s3-' + r.status);
    }
    return r;
  }

  async function head(key: string) {
    const r = await dotaz('HEAD', key);
    return r && objekt(key, r.headers);
  }

  return {
    head,
    async get(key) {
      const r = await dotaz('GET', key);
      if (!r) return null;
      const meta = objekt(key, r.headers);
      return { ...meta, arrayBuffer: () => r.arrayBuffer() };
    },
    async put(key, data, o = {}) {
      const h: Record<string, string> = {};
      if (o.onlyIf?.etagDoesNotMatch) h['if-none-match'] = o.onlyIf.etagDoesNotMatch;
      if (o.onlyIf?.etagMatches) h['if-match'] = '"' + o.onlyIf.etagMatches + '"';
      if (o.customMetadata) h['x-amz-meta-brana'] = Buffer.from(JSON.stringify(o.customMetadata)).toString('base64url');
      if (o.httpMetadata?.contentType) h['content-type'] = o.httpMetadata.contentType;
      const r = await dotaz('PUT', key, h, data);
      if (!r) return null;
      await r.body?.cancel();
      return { ...objekt(key, r.headers), size: Buffer.byteLength(data), customMetadata: o.customMetadata, uploaded: new Date(now()) };
    },
    async delete(keys) {
      for (const key of [keys].flat()) await (await dotaz('DELETE', key))?.body?.cancel();
    },
    async list({ prefix = '', cursor, startAfter, limit = 1000 }) {
      const q: Record<string, string> = { 'list-type': '2', prefix, 'max-keys': String(Math.min(1000, limit)) };
      if (cursor) q['continuation-token'] = cursor;
      else if (startAfter) q['start-after'] = startAfter;
      const r = await dotaz('GET', '', {}, undefined, q);
      const xml = await r!.text();
      if (!/<ListBucketResult[ >]/.test(xml) || !xml.includes('</ListBucketResult>')) throw Error('s3-xml');
      const truncated = prvek(xml, 'IsTruncated') === 'true';
      const keys = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(x => prvek(x[1], 'Key'));
      if (keys.some(k => !platny(k) || !k.startsWith(prefix))) throw Error('s3-klic');
      const objects: Objekt[] = [];
      for (let i = 0; i < keys.length; i += 12) {
        const davka = await Promise.all(keys.slice(i, i + 12).map(head));
        for (const o of davka) if (o) objects.push(o);
      }
      return { objects, truncated, cursor: truncated ? prvek(xml, 'NextContinuationToken') : undefined };
    },
  };
}
