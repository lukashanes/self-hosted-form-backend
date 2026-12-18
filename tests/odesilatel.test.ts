// Každý web posílá vše ze své domény.
import { describe, expect, it } from 'vitest';
import { sites } from '../priklad';
import { KVOTA } from '../src/jadro/limity';
import { LIMIT_EMAILU } from '../src/mail';
import { naplnit, podani, prostredi } from './fakes';

const domena = (adresa: string) => adresa.split('@')[1];
const patri = (dom: string, hosts: string[], dev = false) =>
  hosts.map((h) => h.replace(/^www[.]/, '')).some((h) => dom === h || dom.endsWith('.' + h) || (dev && h.endsWith('.' + dom)));

describe('Odesílatel podle webu', () => {
  it('registr: odesílatel každého webu je na doméně webu (nebo její subdoméně)', () => {
    for (const s of sites) {
      expect(s.from, s.id).toMatch(/^[a-z0-9._-]+@[a-z0-9.-]+[.][a-z]{2,}$/);
      expect(patri(domena(s.from), s.hosts, s.dev), `${s.id}: ${s.from}`).toBe(true);
    }
  });

  it('e-mail týmu každého webu jde z odesílatele toho webu', async () => {
    for (const site of sites) {
      const t = prostredi();
      t.stav.tsHost = site.hosts[0];
      const [form, def] = Object.entries(site.forms)[0];
      const pole = Object.fromEntries(Object.entries(def.fields).filter(([, f]) => f.required).map(([k, f]) => [k, f.type === 'email' ? 'test@example.com' : 'TEST-1']));
      const res = await t.posli(podani({ web: site.id, form, origin: `https://${site.hosts[0]}`, pole }));
      expect(res.status, site.id).toBe(200);
      expect(t.email.tymu.map((m) => (m.from as { email: string }).email), site.id).toEqual([site.from]);
      expect((t.email.tymu[0].from as { name: string }).name, site.id).toBe(`${site.title} – formulář`);
      expect(t.email.tymu[0].to, site.id).toEqual([site.team, ...(site.kopie || [])]);
    }
  });

  it('upozornění na limit a kvótu jdou z odesílatele webu', async () => {
    const t = prostredi();
    naplnit(t.bucket, 'podani/priklad/2026-11-28/', LIMIT_EMAILU, { stav: 'overeno', email: 'ano' });
    await t.posli(podani());
    expect(t.email.sent.map((m) => [m.from, m.to[0], m.subject])).toEqual([['formulare@example.com', 'admin@example.com', 'Brána: TEST-web přes denní limit e-mailů']]);

    const u = prostredi();
    naplnit(u.bucket, 'podani/odber/2026-11-28/', KVOTA, { stav: 'overeno', email: 'ne' });
    await u.posli(podani({ web: 'odber', form: 'growth-newsletter', origin: 'https://odber.example.com', turnstile: '', pole: { email: 'test@example.com', subscription: 'TEST' } }));
    expect(u.email.sent.map((m) => m.from)).toEqual(['web@mail.odber.example.com']);
  });
});
