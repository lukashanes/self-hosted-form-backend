import { expect, it } from 'vitest';
import { r2Stare } from '../src/uloziste/r2-stare';
import type { Prijem, Uloziste } from '../src/uloziste/rozhrani';
import { FakeR2, ID, naplnit } from './fakes';

function prijem(): Prijem {
  return {
    podani: {
      web: 'test', formular: 'kontakt', id: ID(), stav: 'overeno', turnstile: 'overeno',
      prijato_utc: '2026-12-16T10:00:00.000Z', prijato_praha: '2026-12-16 11:00:00',
      pole: { zprava: 'TEST-podání' }, stranka: 'https://example.com/TEST',
    },
    form: { title: 'TEST-kontakt', fields: { zprava: { type: 'text', required: true, max: 100 } } },
    soubory: [], otisk: async () => 'TEST-otisk', ukoly: ['tym', 'tabulka'],
  };
}

it('úkoly patří prvnímu přijetí, opakování rozlišuje duplicitu a kolizi', async () => {
  const uloziste: Uloziste = r2Stare(new FakeR2() as unknown as R2Bucket);
  const v = prijem();
  expect(await uloziste.prijmi(v)).toMatchObject({ druh: 'nove', ukoly: ['tym', 'tabulka'] });
  const znovu = await uloziste.prijmi(v);
  expect(znovu.druh).toBe('duplicita');
  expect(znovu).not.toHaveProperty('ukoly');
  const jine = { ...v.podani, pole: { zprava: 'TEST-jiný obsah' } };
  expect((await uloziste.prijmi({ ...v, podani: jine, otisk: async () => 'TEST-jiný' })).druh).toBe('kolize');
});

it('kvóta odmítne neověřené podání ještě před čtením souborů', async () => {
  const bucket = new FakeR2();
  naplnit(bucket, 'podani/test/2026-12-16/', 1000, { stav: 'neovereno' });
  const uloziste: Uloziste = r2Stare(bucket as unknown as R2Bucket);
  const v = prijem();
  v.podani.stav = 'neovereno';
  v.otisk = async () => { throw new Error('TEST-předčasné čtení'); };
  expect((await uloziste.prijmi(v)).druh).toBe('kvota');
});

it('povýšení při souběhu bez příloh neplánuje druhý e-mail týmu', async () => {
  const bucket = new FakeR2();
  const uloziste: Uloziste = r2Stare(bucket as unknown as R2Bucket);
  const v = prijem();
  const put = bucket.put.bind(bucket);
  bucket.put = async (klic, telo, volby) => {
    if (klic.startsWith('podani/')) {
      bucket.put = put;
      const podani = { ...v.podani, stav: 'neovereno', turnstile: 'neovereno (chybi)' } as const;
      expect(await uloziste.prijmi({ ...v, podani })).toMatchObject({ druh: 'nove', ukoly: ['tym', 'tabulka'] });
    }
    return put(klic, telo, volby);
  };
  expect(await uloziste.prijmi(v)).toMatchObject({ druh: 'povyseno', podani: { stav: 'overeno' }, ukoly: ['tabulka'] });
});
