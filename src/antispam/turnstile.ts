import type { Overeni } from '../jadro/podani';

const TURNSTILE_MS = 3000;

export const turnstile = (fetcher: typeof fetch, secret: unknown): Overeni => async (token, host) => {
  if (typeof token !== 'string' || !token || token.length > 2048) return { ok: false, duvod: 'chybi' };
  if (typeof secret !== 'string' || !secret) return { ok: false, duvod: 'bez-secretu' };
  try {
    const res = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret, response: token }),
      signal: AbortSignal.timeout(TURNSTILE_MS),
    });
    if (!res.ok) return { ok: false, duvod: 'nedostupny' };
    const v = (await res.json()) as { success?: boolean; hostname?: string; 'error-codes'?: string[] };
    if (v.success === true && v.hostname === host) return { ok: true, duvod: 'ok' };
    return { ok: false, duvod: v.success === true ? 'hostname' : (v['error-codes'] || []).join(',').slice(0, 80) || 'neplatny' };
  } catch {
    return { ok: false, duvod: 'nedostupny' };
  }
};
