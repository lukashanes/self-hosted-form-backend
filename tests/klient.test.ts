// Skutečný skript s místním formulářem bez prohlížeče, sítě a skutečných hodin.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const klient = readFileSync('client/brana.js', 'utf8');

function karta(nastaveni: Record<string, string> = {}) {
  let koncept: string | null = null;
  const sessionStorage = {
    getItem: () => koncept,
    setItem: (_: string, v: string) => { koncept = v; },
    removeItem: () => { koncept = null; },
  };
  const pokusy: { id: string; turnstile: string; stranka: string }[] = [];
  function nacti(getResponse = () => 'TEST-token') {
    let odesli!: () => void;
    const stav = { textContent: '', setAttribute() {}, appendChild: (el: unknown) => el };
    const form = {
      getAttribute: (k: string) => nastaveni[k] || (k === 'data-brana' ? 'https://example.com/TEST' : k === 'data-sitekey' ? 'TEST' : ''),
      querySelector: () => stav, querySelectorAll: () => [], elements: { namedItem: () => null }, reset() {},
      addEventListener(k: string, fn: (e: unknown) => void) {
        if (k === 'submit') odesli = () => fn({ preventDefault() {} });
      },
    };
    runInNewContext(klient, {
      crypto, Date, sessionStorage, setTimeout, clearTimeout, location: new URL('https://example.com/TEST?kontakt=test@example.com#TEST-soukrome'),
      document: { querySelectorAll: () => [form], createElement: () => ({ addEventListener() {} }) },
      window: { turnstile: { render: () => 1, getResponse, reset() {} } },
      FormData: class extends FormData { constructor() { super(); this.set('name', 'TEST-jméno'); } },
      fetch: async (_: string, init: RequestInit) => {
        pokusy.push(JSON.parse(String(init.body)));
        throw new Error('TEST-ztracená odpověď');
      },
    });
    return async () => {
      await Promise.resolve();
      odesli();
      await vi.advanceTimersByTimeAsync(3100);
      return stav.textContent;
    };
  }
  return { nacti, pokusy, sessionStorage };
}

it('výjimka getResponse nezablokuje podání při výpadku Turnstile', async () => {
  vi.useFakeTimers();
  try {
    const t = karta();
    await t.nacti(() => { throw new Error('TEST-widget'); })();
    expect(t.pokusy.map((p) => p.turnstile)).toEqual(['']);
  } finally { vi.useRealTimers(); }
});

it('po ztrátě odpovědi a obnovení stránky se stejný koncept odešle se stejným ID', async () => {
  vi.useFakeTimers();
  try {
    const t = karta();
    await t.nacti()();
    await t.nacti()();
    expect(t.pokusy).toHaveLength(2);
    expect(t.pokusy[1].id).toBe(t.pokusy[0].id);
  } finally { vi.useRealTimers(); }
});

it('koncept po chybě odeslání bez události input zmizí i v otevřené kartě do 24 hodin', async () => {
  vi.useFakeTimers();
  try {
    const t = karta();
    await t.nacti()();
    expect(t.sessionStorage.getItem()).toContain('TEST-jméno');
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(t.sessionStorage.getItem()).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('klient neposílá soukromé parametry ani fragment adresy stránky', async () => {
  vi.useFakeTimers();
  try {
    const t = karta();
    await t.nacti()();
    expect(t.pokusy[0].stranka).toBe('https://example.com/TEST');
  } finally { vi.useRealTimers(); }
});

it('klient má českou výchozí chybu, anglickou verzi a vlastní text formuláře', async () => {
  vi.useFakeTimers();
  try {
    expect(await karta().nacti()()).toContain('Odeslání se nepovedlo.');
    expect(await karta({ 'data-brana-jazyk': 'en' }).nacti()()).toContain('Could not send');
    expect(await karta({ 'data-brana-sit': 'TEST-síť' }).nacti()()).toBe('TEST-síť ');
  } finally { vi.useRealTimers(); }
});
