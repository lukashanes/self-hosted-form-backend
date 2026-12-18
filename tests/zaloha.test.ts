// B4: záloha do D1 při výpadku R2, obnova kurzorem a dokončení e-mailu, který zůstal ve stavu `ceka`.
import { describe, expect, it } from 'vitest';
import { sites } from '../priklad';
import { LIMIT_NEOVERENYCH, odmitnutoMeta } from '../src/mail';
import { RADKU_PODEZRELYCH, souhrn } from '../src/souhrn';
import { CEKA_MS, KVOTA_ZALOHY, MAX_POKUSU, dokoncitEmail, obnova } from '../src/zaloha';
import { ID, REGISTR_S_PRILOHAMI, naplnit, podani, prostredi } from './fakes';

const DEN = '2026-11-28';
const TED = Date.parse('2026-11-28T10:00:00Z');
const POZDEJI = TED + 10 * 60_000;
const tym = (t: ReturnType<typeof prostredi>) => t.email.sent.filter((m) => /^(\[Neověřeno\] )?TEST-web: /.test(m.subject));
const upozorneni = (t: ReturnType<typeof prostredi>) => t.email.sent.filter((m) => m.subject.startsWith('Brána: úložiště R2'));

function sPrilohou(id: string) {
  const fd = new FormData();
  fd.append('data', JSON.stringify({ id, turnstile: 'platny', stranka: 'https://example.com/porucha', pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST-porucha' } }));
  fd.append('fotky', new File([new TextEncoder().encode('%PDF-1.4 TEST')], 'C:\\fotky\\TEST.pdf', { type: 'application/pdf' }));
  return new Request('https://forms.example.com/s/priklad/porucha', { method: 'POST', headers: { Origin: 'https://example.com' }, body: fd });
}

describe('B4 záloha D1 při výpadku R2', () => {
  it('výpadek R2: 200 s potvrzenkou, text v D1, žádný e-mail týmu, jedno upozornění denně', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    const id = ID();
    const res = await t.posli(podani({ id }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ potvrzenka: id.slice(0, 12) });
    const [r] = t.d1.radky();
    expect(r).toMatchObject({ web: 'priklad', id, den: DEN, klic: `podani/priklad/${DEN}/${id}.json`, stav: 'ceka', pokusy: 0 });
    expect(JSON.parse(r.telo as string)).toMatchObject({ id, stav: 'neovereno', turnstile: 'overeno', cesta: 'zaloha', pole: { name: 'TEST-Jan' } });
    expect(tym(t)).toHaveLength(0);
    expect(upozorneni(t)).toHaveLength(1);
    expect(upozorneni(t)[0]).toMatchObject({ to: ['admin@example.com'] });

    expect((await t.posli(podani())).status).toBe(200);
    expect(t.d1.radky()).toHaveLength(2);
    expect(upozorneni(t)).toHaveLength(1);
  });

  it('bez vazby D1 zůstává 503 a nic se neuloží', async () => {
    const t = prostredi();
    t.bucket.vypadek = true;
    expect((await t.posli(podani())).status).toBe(503);
    expect(t.d1.radky()).toHaveLength(0);
    expect(t.email.sent).toHaveLength(0);
  });

  it('výpadek R2 i D1: 503, formulář zůstane návštěvníkovi', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    t.d1.vypadek = true;
    const res = await t.posli(podani());
    expect(res.status).toBe(503);
    expect(((await res.json()) as { email: string }).email).toBe('admin@example.com');
  });

  it('jen zápis do R2 selže (čtení jde): také záloha', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.putMode = 'error';
    expect((await t.posli(podani())).status).toBe(200);
    expect(t.d1.radky()).toHaveLength(1);
  });

  it('příloha se při výpadku neuloží a návštěvník to vidí, text projde', async () => {
    const t = prostredi({ zaloha: true, sites: REGISTR_S_PRILOHAMI });
    t.bucket.vypadek = true;
    const id = ID();
    const res = await t.posli(sPrilohou(id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ potvrzenka: id.slice(0, 12), odmitnuto: [{ nazev: 'TEST.pdf', duvod: 'příloha se kvůli dočasnému výpadku úložiště neuložila' }] });
    const telo = JSON.parse(t.d1.radky()[0].telo as string);
    expect(telo.prilohy).toBeUndefined();
    expect(telo.odmitnute).toEqual([{ nazev: 'TEST.pdf', duvod: 'uloziste' }]);
  });

  it('stejné ID znovu: stejná potvrzenka a jeden řádek; jiný obsah pod stejným ID: 409', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    const id = ID();
    expect((await t.posli(podani({ id }))).status).toBe(200);
    const znovu = await t.posli(podani({ id }));
    expect(znovu.status).toBe(200);
    expect(await znovu.json()).toEqual({ potvrzenka: id.slice(0, 12) });
    const jiny = await t.posli(podani({ id, pole: { name: 'TEST-Jiný', email: 'test@example.com', message: 'TEST' } }));
    expect(jiny.status).toBe(409);
    expect(t.d1.radky()).toHaveLength(1);
  });

  it(`kvóta zálohy ${KVOTA_ZALOHY.overeno} ověřených podání na web a den: další dostane 503`, async () => {
    const t = prostredi({ zaloha: true });
    const vloz = t.d1.db.prepare("INSERT INTO zaloha (web, id, den, klic, telo, otisk, kategorie, vytvoreno) VALUES ('priklad', ?, ?, 'k', '{}', 'o', 'overeno', 'x')");
    for (let i = 0; i < KVOTA_ZALOHY.overeno; i++) vloz.run(`id-${i}`, DEN);
    t.bucket.vypadek = true;
    expect((await t.posli(podani())).status).toBe(503);
    expect(t.d1.radky()).toHaveLength(KVOTA_ZALOHY.overeno);
  });

  it('obnova po návratu R2: záznam v R2, e-mail týmu [Neověřeno] jednou, řádek obnoven', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    const id = ID();
    await t.posli(podani({ id }));
    t.bucket.vypadek = false;
    expect(await obnova(t.env, sites, POZDEJI)).toMatchObject({ obnoveno: 1, r2: true });
    const klic = `podani/priklad/${DEN}/${id}.json`;
    expect(t.bucket.json(klic)).toMatchObject({ id, stav: 'neovereno', cesta: 'zaloha' });
    expect(t.bucket.data.get(klic)!.customMetadata).toMatchObject({ stav: 'neovereno', email: 'ano', cesta: 'zaloha', turnstile: 'overeno', kvotaEmailu: 'rezervovano' });
    expect(tym(t)).toHaveLength(1);
    expect(tym(t)[0].subject).toMatch(/^\[Neověřeno\] TEST-web: /);
    expect(tym(t)[0].attachments).toBeUndefined();
    expect(t.d1.radky()[0]).toMatchObject({ stav: 'obnoveno' });

    expect(await obnova(t.env, sites, POZDEJI + 600_000)).toMatchObject({ obnoveno: 0, dokonceno: 0 });
    expect(tym(t)).toHaveLength(1);
  });

  it('obnova při trvajícím výpadku R2 nic nemění a nepočítá pokusy', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    await t.posli(podani());
    for (let i = 0; i < MAX_POKUSU + 2; i++) expect(await obnova(t.env, sites, POZDEJI)).toMatchObject({ r2: false });
    expect(t.d1.radky()[0]).toMatchObject({ stav: 'ceka', pokusy: 0 });
  });

  it('podání, které mezitím prošlo do R2 samo (opakování), se neobnoví podruhé a e-mail nejde dvakrát', async () => {
    const t = prostredi({ zaloha: true });
    const id = ID();
    t.bucket.vypadek = true;
    await t.posli(podani({ id }));
    t.bucket.vypadek = false;
    expect((await t.posli(podani({ id }))).status).toBe(200);
    expect(tym(t)).toHaveLength(1);
    await obnova(t.env, sites, POZDEJI);
    expect(tym(t)).toHaveLength(1);
    expect(t.bucket.keys('podani/')).toEqual([`podani/priklad/${DEN}/${id}.json`]);
    expect(t.d1.radky()[0]).toMatchObject({ stav: 'obnoveno' });
  });

  it('vadný záznam se po opakovaných chybách odloží stranou a neblokuje ostatní (kurzor)', async () => {
    const t = prostredi({ zaloha: true });
    t.d1.db.prepare("INSERT INTO zaloha (web, id, den, klic, telo, otisk, vytvoreno) VALUES ('priklad', 'vadny', ?, 'podani/priklad/x/vadny.json', 'neni json', 'o', 'x')").run(DEN);
    t.bucket.vypadek = true;
    const id = ID();
    await t.posli(podani({ id }));
    t.bucket.vypadek = false;
    await obnova(t.env, sites, POZDEJI);
    expect(t.bucket.keys('podani/')).toEqual([`podani/priklad/${DEN}/${id}.json`]);
    for (let i = 1; i < MAX_POKUSU; i++) await obnova(t.env, sites, POZDEJI);
    expect(t.d1.radky("id = 'vadny'")[0]).toMatchObject({ stav: 'odlozeno', pokusy: MAX_POKUSU });
    expect(t.d1.radky(`id = '${id}'`)[0]).toMatchObject({ stav: 'obnoveno' });
  });

  it(`obnovené podání je neověřené: nad limitem ${LIMIT_NEOVERENYCH} neověřených jde bez e-mailu, upozornění jednou`, async () => {
    const t = prostredi({ zaloha: true });
    for (let i = 1; i <= LIMIT_NEOVERENYCH; i++)
      t.bucket.data.set(`limity/priklad/${DEN}/email/neovereno/${String(i).padStart(3, '0')}`, { body: 'x', customMetadata: { typ: 'neovereno', id: `x${i}`, stav: 'neovereno' } });
    t.bucket.vypadek = true;
    const id = ID();
    await t.posli(podani({ id }));
    t.bucket.vypadek = false;
    await obnova(t.env, sites, POZDEJI);
    expect(t.bucket.data.get(`podani/priklad/${DEN}/${id}.json`)!.customMetadata).toMatchObject({ email: 'limit' });
    expect(tym(t)).toHaveLength(0);
    expect(t.email.sent.filter((m) => m.subject.includes('přes denní limit e-mailů'))).toHaveLength(1);
  });

  it('ranní souhrn hlásí neobnovenou zálohu a podání přijaté přes zálohu', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    await t.posli(podani());
    t.bucket.vypadek = false;
    t.email.sent.length = 0;
    await souhrn(t.env, sites, DEN);
    const z = t.email.sent.find((m) => m.subject.startsWith('Brána: záloha D1'))!;
    expect(z).toMatchObject({ to: ['admin@example.com'] });
    expect(z.text).toContain('čeká na obnovu 1, odloženo po opakovaných chybách 0');

    await obnova(t.env, sites, POZDEJI);
    t.email.sent.length = 0;
    await souhrn(t.env, sites, DEN);
    expect(t.email.sent.map((m) => m.subject)).toEqual([`TEST-web: souhrn formulářů za ${DEN}`]);
    expect(t.email.sent[0].text).toContain('přijato přes zálohu D1');
  });
});

describe('B4 e-mail týmu ve stavu ceka', () => {
  /** Zápis metadat po rezervaci e-mailu selže (podmíněný zápis s etagMatches). */
  function selzeMetadata(t: ReturnType<typeof prostredi>) {
    const put = t.bucket.put.bind(t.bucket);
    let selhat = true;
    t.bucket.put = async (key, body, opts) => {
      if (selhat && key.startsWith('podani/') && (opts?.onlyIf as R2Conditional | undefined)?.etagMatches !== undefined) {
        selhat = false;
        throw new Error('TEST: zápis metadat selhal');
      }
      return put(key, body, opts);
    };
  }

  it('503 po rezervaci, opakování se stejným ID: 200 a právě jeden e-mail týmu', async () => {
    const t = prostredi();
    selzeMetadata(t);
    const id = ID();
    expect((await t.posli(podani({ id }))).status).toBe(503);
    const klic = `podani/priklad/${DEN}/${id}.json`;
    expect(t.bucket.data.get(klic)!.customMetadata.email).toBe('ceka');
    expect(tym(t)).toHaveLength(0);

    const znovu = await t.posli(podani({ id }));
    expect(znovu.status).toBe(200);
    expect(await znovu.json()).toEqual({ potvrzenka: id.slice(0, 12) });
    expect(tym(t)).toHaveLength(1);
    expect(t.bucket.data.get(klic)!.customMetadata).toMatchObject({ email: 'ano', kvotaEmailu: 'rezervovano' });
    // Rezervace z prvního pokusu platí dál, nová se nebere.
    expect(t.bucket.keys(`limity/priklad/${DEN}/email/celkem/`)).toHaveLength(1);

    expect((await t.posli(podani({ id }))).status).toBe(200);
    expect(tym(t)).toHaveLength(1);
  });

  it('bez opakování e-mail dokončí cron, až je `ceka` starší než 3 minuty; jen jednou', async () => {
    const t = prostredi();
    selzeMetadata(t);
    const id = ID();
    await t.posli(podani({ id }));
    expect(await obnova(t.env, sites, TED + CEKA_MS - 1000)).toMatchObject({ dokonceno: 0 });
    expect(tym(t)).toHaveLength(0);
    expect(await obnova(t.env, sites, TED + CEKA_MS + 1000)).toMatchObject({ dokonceno: 1 });
    expect(tym(t)).toHaveLength(1);
    await obnova(t.env, sites, TED + 2 * CEKA_MS);
    expect(tym(t)).toHaveLength(1);
  });

  it('souběžné dokončení: e-mail odejde jen jednou', async () => {
    const t = prostredi();
    selzeMetadata(t);
    const id = ID();
    await t.posli(podani({ id }));
    const klic = `podani/priklad/${DEN}/${id}.json`;
    const vysledky = await Promise.all([dokoncitEmail(t.env, sites, klic), dokoncitEmail(t.env, sites, klic), dokoncitEmail(t.env, sites, klic)]);
    expect(vysledky.filter((v) => v === 'odeslano')).toHaveLength(1);
    expect(tym(t)).toHaveLength(1);
  });

  it('ranní souhrn u visícího e-mailu napíše, že neodešel', async () => {
    const t = prostredi();
    selzeMetadata(t);
    await t.posli(podani());
    await souhrn(t.env, sites, DEN);
    expect(t.email.sent.at(-1)!.text).toContain('e-mail týmu zatím neodešel');
  });
});

describe('B3/B4 opravy po kontrole Gemini', () => {
  it('chyba R2 při rezervaci e-mailu není limit: 503, `ceka`, opakování pošle jeden e-mail', async () => {
    const t = prostredi();
    const put = t.bucket.put.bind(t.bucket);
    let selhat = true;
    t.bucket.put = async (key, body, opts) => {
      if (selhat && key.includes('/email/')) {
        selhat = false;
        throw new Error('TEST: rezervace selhala');
      }
      return put(key, body, opts);
    };
    const id = ID();
    expect((await t.posli(podani({ id }))).status).toBe(503);
    const klic = `podani/priklad/${DEN}/${id}.json`;
    expect(t.bucket.data.get(klic)!.customMetadata.email).toBe('ceka');
    expect(t.email.sent.filter((m) => m.subject.includes('přes denní limit'))).toHaveLength(0);
    expect((await t.posli(podani({ id }))).status).toBe(200);
    expect(tym(t)).toHaveLength(1);
    expect(t.bucket.data.get(klic)!.customMetadata).toMatchObject({ email: 'ano', kvotaEmailu: 'rezervovano' });
  });

  it('kvóta zálohy po druzích: plná neověřená nezablokuje ověřené podání', async () => {
    const t = prostredi({ zaloha: true });
    const vloz = t.d1.db.prepare("INSERT INTO zaloha (web, id, den, klic, telo, otisk, kategorie, vytvoreno) VALUES ('priklad', ?, ?, 'k', '{}', 'o', 'neovereno', 'x')");
    for (let i = 0; i < KVOTA_ZALOHY.neovereno; i++) vloz.run(`id-${i}`, DEN);
    t.bucket.vypadek = true;
    expect((await t.posli(podani())).status).toBe(200);
    expect(t.d1.radky("kategorie = 'overeno'")).toHaveLength(1);
    t.stav.ts = 'down';
    expect((await t.posli(podani())).status).toBe(503);
    expect(t.d1.radky("kategorie = 'neovereno'")).toHaveLength(KVOTA_ZALOHY.neovereno);
  });

  it('obnova se zkušebním zápisem: když jde jen čtení, nic se neodkládá a pokusy se nepočítají', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    await t.posli(podani());
    t.bucket.vypadek = false;
    t.bucket.putMode = 'error';
    for (let i = 0; i < MAX_POKUSU + 2; i++) expect(await obnova(t.env, sites, POZDEJI)).toMatchObject({ r2: false });
    expect(t.d1.radky()[0]).toMatchObject({ stav: 'ceka', pokusy: 0 });
  });

  it('podání, které po půlnoci prošlo do R2 pod dalším dnem, se neobnoví podruhé', async () => {
    const t = prostredi({ zaloha: true });
    const id = ID();
    t.bucket.vypadek = true;
    await t.posli(podani({ id }));
    t.bucket.vypadek = false;
    const zitra = '2026-11-29';
    t.stav.now = Date.parse(`${zitra}T08:00:00Z`);
    expect((await t.posli(podani({ id }))).status).toBe(200);
    expect(tym(t)).toHaveLength(1);
    await obnova(t.env, sites, t.stav.now + 10 * 60_000);
    expect(t.bucket.keys('podani/')).toEqual([`podani/priklad/${zitra}/${id}.json`]);
    expect(tym(t)).toHaveLength(1);
    expect(t.d1.radky()[0]).toMatchObject({ stav: 'obnoveno' });
  });

  it('jiný obsah pod stejným ID: kopie `-zaloha` si bere vlastní rezervaci e-mailu, cizí nepřevezme', async () => {
    const t = prostredi({ zaloha: true });
    const id = ID();
    t.bucket.vypadek = true;
    await t.posli(podani({ id }));
    t.bucket.vypadek = false;
    expect((await t.posli(podani({ id, pole: { name: 'TEST-Jiný', email: 'test@example.com', message: 'TEST-jiný obsah' } }))).status).toBe(200);
    expect(tym(t)).toHaveLength(1);
    await obnova(t.env, sites, POZDEJI);
    expect(t.bucket.keys('podani/').sort()).toEqual([`podani/priklad/${DEN}/${id}-zaloha.json`, `podani/priklad/${DEN}/${id}.json`]);
    expect(t.bucket.keys(`limity/priklad/${DEN}/email/celkem/`)).toHaveLength(2);
    expect(tym(t)).toHaveLength(2);
    await obnova(t.env, sites, POZDEJI + 60_000);
    expect(tym(t)).toHaveLength(2);
  });

  it('vyplněná past při výpadku R2: druh zálohy podle Turnstile, po obnově jeden e-mail týmu', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    const id = ID();
    expect((await t.posli(podani({ id, pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST', fg_hp: '1' } }))).status).toBe(200);
    const [r] = t.d1.radky();
    expect(r).toMatchObject({ kategorie: 'overeno', klic: `podani/priklad/${DEN}/${id}.json` });
    expect(JSON.parse(r.telo as string)).toMatchObject({ stav: 'neovereno', past: 'vyplnena', cesta: 'zaloha' });
    t.bucket.vypadek = false;
    await obnova(t.env, sites, POZDEJI);
    expect(t.bucket.keys('podezrele/')).toHaveLength(0);
    expect(t.bucket.json(`podani/priklad/${DEN}/${id}.json`)).toMatchObject({ past: 'vyplnena' });
    expect(t.bucket.data.get(`podani/priklad/${DEN}/${id}.json`)!.customMetadata).toMatchObject({ past: 'vyplnena', cesta: 'zaloha' });
    expect(tym(t)).toHaveLength(1);
    expect(tym(t)[0].subject).toMatch(/^\[Neověřeno\] /);
  });

  it('starší podání v podezrele/ (před změnou pravidla): opakování stejného ID dostane 409, nové odeslání projde', async () => {
    const t = prostredi();
    const id = ID();
    await t.bucket.put(`podezrele/priklad/${DEN}/${id}.json`, JSON.stringify({ id, web: 'priklad', formular: 'contact', stav: 'podezrele', pole: {} }), {
      customMetadata: { stav: 'podezrele', email: 'ne', otisk: 'stary' },
    });
    const res = await t.posli(podani({ id, pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST', fg_hp: '1' } }));
    expect(res.status).toBe(409);
    expect(t.bucket.keys('podani/')).toHaveLength(0);
    expect(tym(t)).toHaveLength(0);
    // Starší záznam bez otisku (legacyShoda) také 409.
    const id2 = ID();
    await t.bucket.put(`podezrele/priklad/${DEN}/${id2}.json`, JSON.stringify({ id: id2, web: 'priklad', formular: 'contact', stav: 'podezrele', pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST' } }), {
      customMetadata: { stav: 'podezrele', email: 'ne' },
    });
    expect((await t.posli(podani({ id: id2 }))).status).toBe(409);
    // Klient po 409 pošle nové ID: projde jako běžné podání s e-mailem.
    expect((await t.posli(podani())).status).toBe(200);
    expect(t.bucket.keys('podani/')).toHaveLength(1);
    expect(tym(t)).toHaveLength(1);
  });

  it('starší řádek zálohy v podezrele/: stejné ID mezitím prošlo do podani/, obnova nic nezdvojí', async () => {
    const t = prostredi({ zaloha: true });
    const id = ID();
    const telo = { id, web: 'priklad', formular: 'contact', stav: 'podezrele', turnstile: 'overeno', prijato_utc: new Date(TED).toISOString(), cesta: 'zaloha',
      pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST' } };
    t.d1.db.prepare("INSERT INTO zaloha (web, id, den, klic, telo, otisk, kategorie, vytvoreno) VALUES ('priklad', ?, ?, ?, ?, 'stary', 'podezrele', 'x')")
      .run(id, DEN, `podezrele/priklad/${DEN}/${id}.json`, JSON.stringify(telo));
    expect((await t.posli(podani({ id }))).status).toBe(200);
    expect(tym(t)).toHaveLength(1);
    await obnova(t.env, sites, POZDEJI);
    expect(t.bucket.keys('podezrele/')).toHaveLength(0);
    expect(t.bucket.keys('podani/')).toEqual([`podani/priklad/${DEN}/${id}.json`]);
    expect(tym(t)).toHaveLength(1);
    expect(t.d1.radky()[0]).toMatchObject({ stav: 'obnoveno' });
  });

  it('starší řádek zálohy v podezrele/ bez souběhu: obnoví se do podezrele/ bez e-mailu', async () => {
    const t = prostredi({ zaloha: true });
    const id = ID();
    const telo = { id, web: 'priklad', formular: 'contact', stav: 'podezrele', turnstile: 'overeno', prijato_utc: new Date(TED).toISOString(), cesta: 'zaloha',
      pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST' } };
    t.d1.db.prepare("INSERT INTO zaloha (web, id, den, klic, telo, otisk, kategorie, vytvoreno) VALUES ('priklad', ?, ?, ?, ?, 'stary', 'podezrele', 'x')")
      .run(id, DEN, `podezrele/priklad/${DEN}/${id}.json`, JSON.stringify(telo));
    await obnova(t.env, sites, POZDEJI);
    expect(t.bucket.keys('podezrele/')).toEqual([`podezrele/priklad/${DEN}/${id}.json`]);
    expect(tym(t)).toHaveLength(0);
    expect(t.d1.radky()[0]).toMatchObject({ stav: 'obnoveno' });
  });

  it('obnova bere nejdřív podání ověřená při příjmu: neověření roboti z fronty jim nevezmou limit e-mailů', async () => {
    const t = prostredi({ zaloha: true });
    t.bucket.vypadek = true;
    t.stav.ts = 'down';
    for (let i = 0; i < LIMIT_NEOVERENYCH + 5; i++)
      expect((await t.posli(podani({ pole: { name: `TEST-bot${i}`, email: 'bot@example.com', message: 'TEST', fg_hp: '1' } }))).status).toBe(200);
    t.stav.ts = 'ok';
    const id = ID();
    expect((await t.posli(podani({ id }))).status).toBe(200);
    expect(t.d1.radky("kategorie = 'neovereno'")).toHaveLength(LIMIT_NEOVERENYCH + 5);
    t.bucket.vypadek = false;
    await obnova(t.env, sites, POZDEJI);
    expect(t.bucket.data.get(`podani/priklad/${DEN}/${id}.json`)!.customMetadata.email).toBe('ano');
    expect(tym(t).filter((m) => m.text.includes('TEST-Jan'))).toHaveLength(1);
    expect(t.d1.radky(`id = '${id}'`)[0]).toMatchObject({ stav: 'obnoveno' });
  });

  it('vyplněná past bez Turnstile při výpadku R2: druh neovereno a jeho kvóta, ověřená kvóta nedotčená', async () => {
    const t = prostredi({ zaloha: true });
    const vloz = t.d1.db.prepare("INSERT INTO zaloha (web, id, den, klic, telo, otisk, kategorie, vytvoreno) VALUES ('priklad', ?, ?, 'k', '{}', 'o', 'neovereno', 'x')");
    for (let i = 0; i < KVOTA_ZALOHY.neovereno; i++) vloz.run(`id-${i}`, DEN);
    t.bucket.vypadek = true;
    t.stav.ts = 'down';
    const bot = podani({ pole: { name: 'TEST-bot', email: 'bot@example.com', message: 'TEST', fg_hp: '1' } });
    expect((await t.posli(bot)).status).toBe(503);
    expect(t.d1.radky("kategorie = 'overeno'")).toHaveLength(0);
  });

  it('vyplněná past s přílohou při výpadku R2: příloha odmítnuta, po obnově [Neověřeno] bez přílohy', async () => {
    const t = prostredi({ zaloha: true, sites: REGISTR_S_PRILOHAMI });
    t.bucket.vypadek = true;
    const id = ID();
    const fd = new FormData();
    fd.append('data', JSON.stringify({ id, turnstile: 'platny', stranka: 'https://example.com/porucha', pole: { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST-porucha', fg_hp: '1' } }));
    fd.append('fotky', new File([new TextEncoder().encode('%PDF-1.4 TEST')], 'TEST.pdf', { type: 'application/pdf' }));
    const res = await t.posli(new Request('https://forms.example.com/s/priklad/porucha', { method: 'POST', headers: { Origin: 'https://example.com' }, body: fd }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { odmitnuto: unknown[] }).odmitnuto).toHaveLength(1);
    t.bucket.vypadek = false;
    await obnova(t.env, REGISTR_S_PRILOHAMI, POZDEJI);
    expect(t.bucket.keys('prilohy/')).toHaveLength(0);
    expect(tym(t)).toHaveLength(1);
    expect(tym(t)[0].subject).toMatch(/^\[Neověřeno\] /);
    expect(tym(t)[0].attachments).toBeUndefined();
  });

  it(`ranní souhrn spočítá všechna podezřelá, vypíše nejvýš ${RADKU_PODEZRELYCH}`, async () => {
    const t = prostredi();
    naplnit(t.bucket, `podezrele/priklad/${DEN}/`, 50, { stav: 'podezrele', email: 'ne', jmeno: 'TEST-bot' });
    await souhrn(t.env, sites, DEN);
    const [m] = t.email.sent;
    expect(m.text).toContain('podezřelá 50');
    expect(m.text.split('TEST-bot').length - 1).toBe(RADKU_PODEZRELYCH);
  });

  it('výpadek D1 nezastaví dokončení visícího e-mailu v R2', async () => {
    const t = prostredi({ zaloha: true });
    const put = t.bucket.put.bind(t.bucket);
    let selhat = true;
    t.bucket.put = async (key, body, opts) => {
      if (selhat && key.startsWith('podani/') && (opts?.onlyIf as R2Conditional | undefined)?.etagMatches !== undefined) {
        selhat = false;
        throw new Error('TEST: zápis metadat selhal');
      }
      return put(key, body, opts);
    };
    await t.posli(podani());
    t.d1.vypadek = true;
    expect(await obnova(t.env, sites, TED + CEKA_MS + 1000)).toMatchObject({ dokonceno: 1, r2: true });
    expect(tym(t)).toHaveLength(1);
  });

  it('souběh obnovy s živým opakováním mezi kontrolou a zápisem: žádná kopie `-zaloha`, jeden e-mail', async () => {
    const t = prostredi({ zaloha: true });
    const id = ID();
    t.bucket.vypadek = true;
    await t.posli(podani({ id }));
    t.bucket.vypadek = false;
    const put = t.bucket.put.bind(t.bucket);
    t.bucket.put = async (key, body, opts) => {
      if (key === `podani/priklad/${DEN}/${id}.json`) {
        t.bucket.put = put;
        expect((await t.posli(podani({ id }))).status).toBe(200);
      }
      return put(key, body, opts);
    };
    await obnova(t.env, sites, POZDEJI);
    expect(t.bucket.keys('podani/')).toEqual([`podani/priklad/${DEN}/${id}.json`]);
    expect(tym(t)).toHaveLength(1);
    expect(t.d1.radky()[0]).toMatchObject({ stav: 'obnoveno' });
  });

  it('seznam odmítnutých souborů v metadatech je vždy platný JSON do 400 bajtů', () => {
    const dlouhe = Array.from({ length: 5 }, (_, i) => ({ nazev: `${i}-` + 'ř'.repeat(80) + '.exe', duvod: 'typ' }));
    const s = odmitnutoMeta(dlouhe)!;
    expect(new TextEncoder().encode(s).byteLength).toBeLessThanOrEqual(400);
    expect(JSON.parse(s).length).toBeGreaterThan(0);
    expect(odmitnutoMeta([{ nazev: 'TEST.exe', duvod: 'typ' }])).toBe('[["TEST.exe","typ"]]');
  });

  it('zalomení řádku ve jméně nejde do předmětu e-mailu; metadata v limitu bajtů', async () => {
    const t = prostredi();
    const nl = String.fromCharCode(10);
    const jmeno = 'TEST-Jan' + nl + 'Bcc: x@example.com';
    expect((await t.posli(podani({ pole: { name: jmeno, email: 'test@example.com', message: 'TEST-' + 'ž'.repeat(900) } }))).status).toBe(200);
    const [m] = tym(t);
    expect(m.subject).not.toContain(nl);
    expect(m.subject).toContain('TEST-Jan Bcc: x@example.com');
    const [klic] = t.bucket.keys('podani/');
    const meta = t.bucket.data.get(klic)!.customMetadata;
    expect(meta.jmeno).not.toContain(nl);
    expect(new TextEncoder().encode(meta.zprava).byteLength).toBeLessThanOrEqual(400);
  });
});
