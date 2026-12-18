// Přílohy podle pravidel formulářů (body 2, 3, 6, 7 a 1) a jejich cesta do R2, e-mailu a souhrnu.
import { describe, expect, it } from 'vitest';
import { sites } from '../priklad';
import { LIMIT_PRILOH_NEOVERENYCH, MAX_MB, nazev, signatura } from '../src/prilohy';
import { souhrn } from '../src/souhrn';
import { FakeD1, ID, REGISTR_S_PRILOHAMI, naplnit, podani, prostredi } from './fakes';

const T = new TextEncoder();
const PDF = T.encode('%PDF-1.4 TEST');
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const WEBP = T.encode('RIFF0000WEBPVP8 ');
const HEIC = new Uint8Array([0, 0, 0, 24, ...T.encode('ftypheic'), 0, 0]);
const HTML = T.encode('<html><script>TEST</script></html>');

const REGISTR = REGISTR_S_PRILOHAMI;

type Priloha = [pole: string, jmeno: string, data: Uint8Array, typ?: string];
function formular(o: { id?: string; turnstile?: string; pole?: Record<string, string>; soubory: Priloha[]; form?: string }) {
  const fd = new FormData();
  fd.append('data', JSON.stringify({ id: o.id ?? ID(), turnstile: o.turnstile ?? 'platny', stranka: 'https://example.com/porucha', pole: o.pole ?? { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST-porucha' } }));
  for (const [p, n, b, t] of o.soubory) fd.append(p, new File([b], n, { type: t || 'application/octet-stream' }));
  return new Request(`https://forms.example.com/s/priklad/${o.form || 'porucha'}`, { method: 'POST', headers: { Origin: 'https://example.com' }, body: fd });
}
const odpoved = async (r: Response) => ({ status: r.status, body: (await r.json()) as { potvrzenka?: string; odmitnuto?: { nazev: string; duvod: string }[]; chyba?: string } });

describe('Přílohy', () => {
  it('nouzová kopie vrátí napoprvé všechny soubory a při opakování počet', async () => {
    const t = prostredi({ sites: REGISTR });
    const soubory: Priloha[] = Array.from({ length: 7 }, (_, i) => ['fotky', i + 'ř'.repeat(40) + '.pdf', PDF]);
    t.env.PRECHOD_PRIKLAD = 'nove';
    const id = ID();
    const posli = async () => odpoved(await t.posli(formular({ id, soubory })));
    expect((await posli()).body.odmitnuto?.map(o => o.nazev)).toEqual(soubory.map(s => s[1]));
    const { body } = await posli();
    expect(body.odmitnuto).toHaveLength(5);
    expect(body).toMatchObject({ odmitnutoCelkem: 7 });
  });

  it('první potvrzenka vypíše všechna odmítnutí, opakování z R2 uvede celkový počet', async () => {
    const t = prostredi({ sites: REGISTR });
    t.env.DB_PRIKLAD = new FakeD1('migrations-web/0001_podani.sql');
    t.env.PRECHOD_PRIKLAD = 'dvoji-stare';
    const id = ID();
    const soubory: Priloha[] = Array.from({ length: 8 }, (_, i) => ['fotky', i + '-TEST.pdf', HTML]);
    const prvni = await odpoved(await t.posli(formular({ id, soubory })));
    const druha = await odpoved(await t.posli(formular({ id, soubory })));
    expect(prvni.body.odmitnuto?.map(o => o.nazev)).toEqual(soubory.map(s => s[1]));
    expect(druha.body.odmitnuto).toEqual(prvni.body.odmitnuto?.slice(0, 5));
    expect(druha.body).toMatchObject({ odmitnutoCelkem: 8 });
    const meta = t.bucket.data.get(t.bucket.keys('podani/')[0])!.customMetadata;
    const dvojice = JSON.parse(meta.odmitnuto).map(([nazev, duvod]: string[]) => [nazev, duvod]);
    expect(dvojice).toEqual(soubory.slice(0, 5).map(s => [s[1], 'typ']));
    meta.odmitnuto = JSON.stringify(dvojice);
    const starsi = await odpoved(await t.posli(formular({ id, soubory })));
    expect(starsi.body).toEqual(druha.body);
    t.env.PRECHOD_PRIKLAD = 'dvoji-nove';
    expect((await odpoved(await t.posli(formular({ id, soubory })))).body).toEqual(prvni.body);
    expect(t.email.sent).toHaveLength(1);
  });

  it('ověřené podání: PDF a JPG v R2, v záznamu, v metadatech, v e-mailu i v souhrnu', async () => {
    const t = prostredi({ sites: REGISTR });
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'zavada.pdf', PDF, 'application/pdf'], ['fotky', 'IMG_1.JPG', JPG, 'image/jpeg']] })));
    expect(r.status).toBe(200);
    expect(r.body.odmitnuto).toBeUndefined();
    const klice = t.bucket.keys('prilohy/priklad/').sort();
    expect(klice).toHaveLength(2);
    expect(klice[0]).toMatch(/^prilohy[/]priklad[/]2026-11-28[/][0-9a-f-]{36}[/]1-[0-9a-f]{64}[.]pdf$/);
    expect(t.bucket.data.get(klice[0])!.contentType).toBe('application/pdf');
    expect(t.bucket.data.get(klice[1])!.contentType).toBe('image/jpeg');
    const [zaznam] = t.bucket.keys('podani/priklad/');
    expect(t.bucket.json(zaznam).prilohy.map((p: { nazev: string }) => p.nazev)).toEqual(['zavada.pdf', 'IMG_1.jpg']);
    expect(t.bucket.data.get(zaznam)!.customMetadata.prilohy).toBe('2');
    const [mail] = t.email.sent;
    expect(mail.subject).not.toContain('Neověřeno');
    expect(mail.attachments!.map((a) => [a.filename, a.type])).toEqual([['zavada.pdf', 'application/pdf'], ['IMG_1.jpg', 'image/jpeg']]);
    expect([...mail.attachments![0].content]).toEqual([...PDF]);
    expect(mail.text).toContain('Přílohy (2): zavada.pdf');
    await souhrn(t.env, REGISTR, '2026-11-28');
    expect(t.email.sent[1].text).toContain('| přílohy 2');
  });

  it('pravidlo 2: soubor na nepovoleném poli se zahodí, text se uloží', async () => {
    const t = prostredi({ sites: REGISTR });
    const r = await odpoved(await t.posli(formular({ soubory: [['jine', 'TEST.pdf', PDF]] })));
    expect(r.status).toBe(200);
    expect(r.body.odmitnuto).toEqual([{ nazev: 'TEST.pdf', duvod: 'formulář tu přílohu nepřijímá' }]);
    expect(t.bucket.keys('prilohy/')).toHaveLength(0);
    expect(t.bucket.keys('podani/')).toHaveLength(1);
    expect(t.email.sent[0].attachments).toBeUndefined();
    expect(t.email.sent[0].text).toContain('Nepřijaté soubory: TEST.pdf');
  });

  it('soubor se jménem textového pole neovlivní text ani přílohu z povoleného pole', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const r = await odpoved(await t.posli(formular({
      id,
      soubory: [['message', 'TEST-mimo.pdf', PDF], ['fotky', 'TEST-povolena.jpg', JPG]],
    })));

    expect(r.status).toBe(200);
    expect(r.body.odmitnuto).toEqual([{ nazev: 'TEST-mimo.pdf', duvod: 'formulář tu přílohu nepřijímá' }]);
    expect(t.bucket.json(`podani/priklad/2026-11-28/${id}.json`).pole.message).toBe('TEST-porucha');
    expect(t.bucket.keys('prilohy/')).toEqual([expect.stringMatching(new RegExp(`^prilohy/priklad/2026-11-28/${id}/1-[0-9a-f]{64}[.]jpg$`))]);
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].text).toContain('Zpráva:\nTEST-porucha');
    expect(t.email.sent[0].attachments?.map((a) => a.filename)).toEqual(['TEST-povolena.jpg']);
  });

  it('pravidlo 2: HTML vydávané za PDF se odmítne podle obsahu, skutečné PDF projde', async () => {
    const t = prostredi({ sites: REGISTR });
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'faktura.pdf', HTML, 'application/pdf'], ['fotky', 'TEST.pdf', PDF, 'application/pdf']] })));
    expect(r.body.odmitnuto?.map((o) => o.nazev)).toEqual(['faktura.pdf']);
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
    expect(t.email.sent[0].attachments).toHaveLength(1);
  });

  it('přípona a MIME nahraného souboru se v R2 i e-mailu řídí signaturou', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const r = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST-zprava.jpg', PDF, 'image/jpeg']] })));

    expect(r).toEqual({ status: 200, body: { potvrzenka: id.slice(0, 12) } });
    const [klic] = t.bucket.keys('prilohy/');
    expect(klic).toMatch(new RegExp(`^prilohy/priklad/2026-11-28/${id}/1-[0-9a-f]{64}[.]pdf$`));
    expect(t.bucket.data.get(klic)).toMatchObject({ contentType: 'application/pdf', body: PDF });
    expect(t.bucket.json(`podani/priklad/2026-11-28/${id}.json`).prilohy).toEqual([
      { pole: 'fotky', nazev: 'TEST-zprava.pdf', typ: 'application/pdf', bajtu: PDF.byteLength, klic },
    ]);
    expect(t.email.sent[0].attachments).toEqual([
      { filename: 'TEST-zprava.pdf', type: 'application/pdf', content: PDF, disposition: 'attachment' },
    ]);
  });

  it('pravidlo 3: neověřené podání má přílohy jen v úložišti, e-mail je bez nich', async () => {
    const t = prostredi({ sites: REGISTR, ts: 'invalid' });
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'TEST.jpg', JPG]] })));
    expect(r.status).toBe(200);
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
    const [mail] = t.email.sent;
    expect(mail.subject).toContain('[Neověřeno]');
    expect(mail.attachments).toBeUndefined();
    expect(mail.text).toContain('Přílohy nejsou připojené');
  });

  it('při výpadku Turnstile projde formulář s prázdným polem pro přílohu', async () => {
    const t = prostredi({ sites: REGISTR, ts: 'down' });
    const id = ID();
    const r = await odpoved(await t.posli(formular({ id, soubory: [['fotky', '', new Uint8Array()]] })));

    const klic = `podani/priklad/2026-11-28/${id}.json`;
    expect(r).toEqual({ status: 200, body: { potvrzenka: id.slice(0, 12) } });
    expect(t.bucket.keys().filter((k) => !k.startsWith('limity/'))).toEqual([klic]);
    expect(t.bucket.keys('prilohy/')).toEqual([]);
    expect(t.bucket.json(klic)).toMatchObject({ stav: 'neovereno', turnstile: 'neovereno (nedostupny)', pole: { message: 'TEST-porucha' } });
    expect(t.bucket.json(klic)).not.toHaveProperty('prilohy');
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].subject).toMatch(/^\[Neověřeno\] /);
    expect(t.email.sent[0].attachments).toBeUndefined();
  });

  it('pravidlo 3: vyplněná past o přílohách nerozhoduje; ověřené je pošle, neověřené jen uloží', async () => {
    const pole = { name: 'TEST-Jan', email: 'test@example.com', message: 'TEST', fg_hp: 'x' };
    const t = prostredi({ sites: REGISTR });
    const r = await odpoved(await t.posli(formular({ pole, soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(r.status).toBe(200);
    expect(r.body.odmitnuto).toBeUndefined();
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
    expect(t.bucket.keys('podezrele/')).toHaveLength(0);
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].attachments).toHaveLength(1);

    const n = prostredi({ sites: REGISTR });
    expect((await odpoved(await n.posli(formular({ pole, turnstile: '', soubory: [['fotky', 'TEST.pdf', PDF]] })))).status).toBe(200);
    expect(n.email.sent).toHaveLength(1);
    expect(n.email.sent[0].subject).toMatch(/^\[Neověřeno\] /);
    expect(n.email.sent[0].attachments).toBeUndefined();
  });

  it('formulář bez příloh multipart nepřijme (415) a nic neuloží', async () => {
    const t = prostredi({ sites: REGISTR });
    const r = await t.posli(formular({ form: 'contact', soubory: [['fotky', 'TEST.pdf', PDF]] }));
    expect(r.status).toBe(415);
    expect(t.bucket.data.size).toBe(0);
  });

  it('pravidlo 6: tělo nad limit bez Content-Length skončí 413 a nic se neuloží', async () => {
    const t = prostredi({ sites: REGISTR });
    const velky = new Uint8Array(2 * 1024 * 1024);
    velky.set(PDF);
    const vzor = formular({ soubory: [] });
    const fd = new FormData();
    fd.append('data', '{}');
    fd.append('fotky', new File([velky], 'TEST.pdf'));
    const r0 = new Response(fd);
    const bajty = new Uint8Array(await r0.arrayBuffer());
    let i = 0;
    const proud = new ReadableStream<Uint8Array>({ pull(c) { if (i >= bajty.length) return c.close(); c.enqueue(bajty.subarray(i, (i += 65536))); } });
    const req = new Request(vzor.url, { method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': r0.headers.get('Content-Type')! }, body: proud, duplex: 'half' } as RequestInit);
    expect(req.headers.get('Content-Length')).toBeNull();
    const r = await odpoved(await t.posli(req));
    expect(r.status).toBe(413);
    expect(r.body.chyba).toContain('nejvýš 1 MB');
    expect(i).toBeLessThan(bajty.length);
    expect(t.bucket.data.size).toBe(0);
    expect(t.stav.tsVolani).toBe(0);
    expect(t.email.sent).toEqual([]);
  });

  it('počet souborů nad limit formuláře: přebytečné se odmítnou', async () => {
    const t = prostredi({ sites: REGISTR });
    const r = await odpoved(await t.posli(formular({ soubory: [1, 2, 3, 4].map((n) => ['fotky', `TEST-${n}.png`, PNG] as Priloha) })));
    expect(t.bucket.keys('prilohy/')).toHaveLength(3);
    expect(r.body.odmitnuto).toEqual([{ nazev: 'TEST-4.png', duvod: 'příliš mnoho souborů' }]);
  });

  it(`pravidlo 7: po ${LIMIT_PRILOH_NEOVERENYCH} neověřených podáních s přílohami se další soubory neuloží, text ano`, async () => {
    const t = prostredi({ sites: REGISTR, ts: 'invalid' });
    naplnit(t.bucket, 'podani/priklad/2026-11-28/', LIMIT_PRILOH_NEOVERENYCH, { stav: 'neovereno', email: 'ne', prilohy: '1' });
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(r.status).toBe(200);
    expect(r.body.odmitnuto?.[0].duvod).toBe('přílohy nyní nelze přijmout');
    expect(t.bucket.keys('prilohy/')).toHaveLength(0);
    expect(t.bucket.keys('podani/')).toHaveLength(LIMIT_PRILOH_NEOVERENYCH + 1);
  });

  it('ověřené podání limit neověřených příloh neomezuje', async () => {
    const t = prostredi({ sites: REGISTR });
    naplnit(t.bucket, 'podani/priklad/2026-11-28/', LIMIT_PRILOH_NEOVERENYCH, { stav: 'neovereno', email: 'ne', prilohy: '1' });
    await t.posli(formular({ soubory: [['fotky', 'TEST.pdf', PDF]] }));
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
  });

  it('opakované odeslání stejného ID: jeden záznam, jedna sada příloh, jeden e-mail', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const a = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', PDF]] })));
    const b = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(b.body.potvrzenka).toBe(a.body.potvrzenka);
    expect(t.bucket.keys('podani/')).toHaveLength(1);
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
    expect(t.email.sent).toHaveLength(1);
  });

  it('syntetický starý záznam bez otisku: shoda ověří text i bajty přílohy, jiný obsah dostane 409', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const podaniKlic = `podani/priklad/2026-11-28/${id}.json`;
    const prilohaKlic = `prilohy/priklad/2026-11-28/${id}/1.pdf`;
    t.bucket.data.set(prilohaKlic, { body: PDF, contentType: 'application/pdf', customMetadata: { id, stav: 'overeno' } });
    t.bucket.data.set(podaniKlic, {
      body: JSON.stringify({
        id, web: 'priklad', formular: 'porucha', prijato_utc: '2026-11-28T09:00:00.000Z', prijato_praha: '2026-11-28 10:00:00',
        stav: 'overeno', turnstile: 'overeno', pole: { name: 'TEST-staré', email: 'test@example.com', message: 'TEST-porucha' },
        stranka: 'https://example.com/porucha', prilohy: [{ pole: 'fotky', nazev: 'TEST.pdf', typ: 'application/pdf', bajtu: PDF.byteLength, klic: prilohaKlic }],
      }),
      customMetadata: { stav: 'overeno', email: 'ano', turnstile: 'overeno', formular: 'porucha', prilohy: '1' },
    });

    expect((await t.posli(formular({ id, pole: { name: 'TEST-staré', email: 'test@example.com', message: 'TEST-porucha' }, soubory: [['fotky', 'TEST.pdf', PDF]] }))).status).toBe(200);
    expect((await t.posli(formular({ id, pole: { name: 'TEST-jiné', email: 'test@example.com', message: 'TEST-porucha' }, soubory: [['fotky', 'TEST.pdf', PDF]] }))).status).toBe(409);
    expect((await t.posli(formular({ id, pole: { name: 'TEST-staré', email: 'test@example.com', message: 'TEST-porucha' }, soubory: [['fotky', 'TEST.pdf', T.encode('%PDF-1.4 JINÝ')]] }))).status).toBe(409);
    expect(t.bucket.keys('podani/')).toEqual([podaniKlic]);
    expect(t.email.sent).toHaveLength(0);
  });

  it('výpadek zápisu přílohy: text se uloží bez souboru a návštěvník uvidí jasné upozornění', async () => {
    const t = prostredi({ sites: REGISTR });
    const put = t.bucket.put.bind(t.bucket);
    t.bucket.put = async (key, ...args) => {
      if (key.startsWith('prilohy/')) throw new Error('TEST: příloha selhala');
      return put(key, ...args);
    };
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(r.status).toBe(200);
    expect(r.body.odmitnuto).toEqual([{ nazev: 'TEST.pdf', duvod: 'příloha se kvůli dočasnému výpadku úložiště neuložila' }]);
    const [klic] = t.bucket.keys('podani/');
    expect(t.bucket.json(klic)).toMatchObject({ pole: { message: 'TEST-porucha' }, odmitnute: [{ nazev: 'TEST.pdf', duvod: 'uloziste' }] });
    expect(t.bucket.json(klic).prilohy).toBeUndefined();
    expect(t.bucket.data.get(klic)!.customMetadata.prilohy).toBe('0');
    expect(t.bucket.keys('prilohy/')).toHaveLength(0);
    expect(t.email.sent.filter((m) => !m.subject.startsWith('Brána:'))).toHaveLength(1);
    expect(t.email.sent.find((m) => !m.subject.startsWith('Brána:'))!.attachments).toBeUndefined();
  });

  it('textový fallback po chybě přílohy dodrží naplněný denní limit e-mailů', async () => {
    const t = prostredi({ sites: REGISTR });
    naplnit(t.bucket, 'podani/priklad/2026-11-28/', 200, { stav: 'overeno', email: 'ano' });
    const put = t.bucket.put.bind(t.bucket);
    t.bucket.put = async (key, ...args) => {
      if (key.startsWith('prilohy/')) throw new Error('TEST: příloha selhala');
      return put(key, ...args);
    };
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(r.status).toBe(200);
    const novy = t.bucket.keys('podani/priklad/2026-11-28/').find((k) => !k.includes('-0000-4000-'))!;
    expect(t.bucket.data.get(novy)!.customMetadata).toMatchObject({ email: 'limit', prilohy: '0' });
    expect(t.bucket.keys('limity/priklad/2026-11-28/email/celkem/')).toHaveLength(0);
    expect(t.email.sent.filter((m) => !m.subject.startsWith('Brána:'))).toHaveLength(0);
    expect(t.email.sent.filter((m) => m.subject.includes('denní limit e-mailů'))).toHaveLength(1);
  });

  it('výpadek R2 při zápisu přílohy: 503 s e-mailem, opakování se stejným ID projde', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    t.bucket.putMode = 'error';
    const a = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(a.status).toBe(503);
    expect(a.body.chyba).toContain('admin@example.com');
    t.bucket.putMode = 'ok';
    const b = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(b.status).toBe(200);
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
    expect(t.email.sent).toHaveLength(1);
  });

  it('po výpadku zápisu záznamu opakování se stejným ID dokončí podání s již uloženou přílohou', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const soubory: Priloha[] = [['fotky', 'TEST.pdf', PDF]];
    const klic = `podani/priklad/2026-11-28/${id}.json`;
    const prilohaVzor = new RegExp(`^prilohy/priklad/2026-11-28/${id}/1-[0-9a-f]{64}[.]pdf$`);
    const put = t.bucket.put.bind(t.bucket);
    t.bucket.put = async (key, body, opts) => {
      if (key === klic) throw new Error('TEST: zápis záznamu do R2 selhal');
      return put(key, body, opts);
    };

    const prvni = await odpoved(await t.posli(formular({ id, soubory })));
    expect(prvni.status).toBe(503);
    expect(prvni.body.potvrzenka).toBeUndefined();
    expect(prvni.body.chyba).toContain('admin@example.com');
    const [priloha] = t.bucket.keys('prilohy/');
    expect(priloha).toMatch(prilohaVzor);
    expect(t.bucket.keys().filter((k) => !k.startsWith('limity/'))).toEqual([priloha]);
    expect(t.email.sent).toEqual([]);

    t.bucket.put = put;
    const druhy = await odpoved(await t.posli(formular({ id, soubory })));
    expect(druhy).toEqual({ status: 200, body: { potvrzenka: id.slice(0, 12) } });
    expect(t.bucket.keys().filter((k) => !k.startsWith('limity/'))).toEqual([priloha, klic]);
    expect(t.bucket.json(klic).prilohy).toMatchObject([{ klic: priloha }]);
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].attachments?.map((a) => a.content)).toEqual([PDF]);
  });

  it('pravidlo 1: formulář s přílohami projde ověřený i při výpadku Turnstile', async () => {
    for (const ts of ['ok', 'down'] as const) {
      const t = prostredi({ sites: REGISTR, ts });
      const r = await t.posli(formular({ soubory: [['fotky', 'TEST.pdf', PDF]] }));
      expect(r.status).toBe(200);
      expect(t.bucket.keys('podani/')).toHaveLength(1);
      expect(t.bucket.keys('prilohy/')).toHaveLength(1);
      expect(t.email.sent).toHaveLength(1);
      expect(t.email.sent[0].attachments?.length ?? 0).toBe(ts === 'ok' ? 1 : 0);
    }
  });

  it('JSON bez příloh na formuláři s přílohami funguje jako dřív', async () => {
    const t = prostredi({ sites: REGISTR });
    const r = await t.posli(podani({ form: 'porucha' }));
    expect(r.status).toBe(200);
    expect(t.bucket.keys('podani/')).toHaveLength(1);
  });

  it('signatury a názvy souborů', () => {
    expect([PDF, JPG, PNG, WEBP, HEIC, HTML].map(signatura)).toEqual(['pdf', 'jpg', 'png', 'webp', 'heic', null]);
    expect(nazev('../../tajne/zprava.exe.pdf', 'pdf')).toBe('zprava.exe.pdf');
    expect(nazev('foto.JPEG', 'jpg')).toBe('foto.jpg');
    expect(nazev('', 'png')).toBe('priloha.png');
    expect(nazev('a<b>:c"d|e?f*.pdf', 'pdf')).toBe('abcdef.pdf');
  });

  it('registr: přílohy jen s povolenými poli a v limitu e-mailu', () => {
    for (const s of [...sites, ...REGISTR])
      for (const f of Object.values(s.forms))
        if (f.files) {
          expect(f.files.pole.length).toBeGreaterThan(0);
          expect(f.files.mb).toBeLessThanOrEqual(MAX_MB);
          expect(f.files.max).toBeGreaterThan(0);
        }
  });

  it('součet velikostí příloh nad limit formuláře (i v rezervě těla) se odmítne', async () => {
    const t = prostredi({ sites: REGISTR });
    const a = new Uint8Array(450 * 1024);
    const b = new Uint8Array(600 * 1024);
    a.set(PDF);
    b.set(PDF);
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'TEST-a.pdf', a], ['fotky', 'TEST-b.pdf', b]] })));
    expect(r.status).toBe(200);
    expect(r.body.odmitnuto).toEqual([{ nazev: 'TEST-b.pdf', duvod: 'přílohy dohromady překračují povolenou velikost' }]);
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);

    const u = prostredi({ sites: REGISTR });
    const tesne = new Uint8Array(1024 * 1024 + 20000);
    tesne.set(PDF);
    const r2 = await odpoved(await u.posli(formular({ soubory: [['fotky', 'TEST-tesne.pdf', tesne]] })));
    expect(r2.status).toBe(200);
    expect(r2.body.odmitnuto?.[0].duvod).toBe('přílohy dohromady překračují povolenou velikost');
    expect(u.bucket.keys('prilohy/')).toHaveLength(0);
  });

  it('pojmenovaný prázdný soubor se odmítne a návštěvník to vidí, prázdné pole bez souboru se ignoruje', async () => {
    const t = prostredi({ sites: REGISTR });
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'TEST-prazdny.pdf', new Uint8Array()], ['fotky', '', new Uint8Array()]] })));
    expect(r.body.odmitnuto).toEqual([{ nazev: 'TEST-prazdny.pdf', duvod: 'nepodporovaný nebo prázdný soubor, povolené jsou PDF, JPG, PNG, WebP a HEIC' }]);
    expect(t.email.sent[0].text).toContain('Nepřijaté soubory: TEST-prazdny.pdf');
  });

  it('název odmítnutého souboru je očištěný od cest a zalomení řádků', async () => {
    const t = prostredi({ sites: REGISTR });
    const zly = 'zavada.pdf' + String.fromCharCode(10) + 'Potvrzenka: podvrzeno';
    const r = await odpoved(await t.posli(formular({ soubory: [['jine', zly, PDF]] })));
    expect(r.body.odmitnuto?.[0].nazev).toBe('zavada.pdfPotvrzenka podvrzeno');
    expect(t.email.sent[0].text).not.toContain(String.fromCharCode(10) + 'Potvrzenka: podvrzeno');
  });

  it('souběh stejného obsahu: ověřený pokus podmíněně povýší neověřený záznam', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const soubory: Priloha[] = [['fotky', 'TEST.pdf', PDF]];
    const put = t.bucket.put.bind(t.bucket);
    t.bucket.put = async (key: string, body: unknown, opts: R2PutOptions = {}) => {
      if (key.startsWith('podani/')) {
        t.bucket.put = put;
        expect((await t.posli(formular({ id, soubory, turnstile: 'spotrebovany' }))).status).toBe(200);
      }
      return put(key, body, opts);
    };
    const r = await t.posli(formular({ id, soubory }));
    expect(r.status).toBe(200);
    const [klic] = t.bucket.keys('podani/');
    expect(t.bucket.data.get(klic)!.customMetadata.stav).toBe('overeno');
    expect(t.bucket.json(klic).prilohy).toHaveLength(1);
    expect(t.email.sent).toHaveLength(2);
    expect(t.email.sent[0].attachments).toBeUndefined();
    expect(t.email.sent[1].attachments?.[0].content).toEqual(PDF);
  });

  it('souběh stejného obsahu bez příloh: povýšení na ověřené nepošle druhý e-mail', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const put = t.bucket.put.bind(t.bucket);
    t.bucket.put = async (key: string, body: unknown, opts: R2PutOptions = {}) => {
      if (key.startsWith('podani/')) {
        t.bucket.put = put;
        expect((await t.posli(formular({ id, soubory: [], turnstile: 'spotrebovany' }))).status).toBe(200);
      }
      return put(key, body, opts);
    };
    expect((await t.posli(formular({ id, soubory: [] }))).status).toBe(200);
    const [klic] = t.bucket.keys('podani/');
    expect(t.bucket.data.get(klic)!.customMetadata).toMatchObject({ stav: 'overeno', email: 'ano' });
    expect(t.email.sent).toHaveLength(1);
  });

  it('opakování stejného ID vrátí i seznam odmítnutých souborů z původního podání', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const prvni = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST-podvrh.pdf', HTML], ['fotky', 'TEST.pdf', PDF]] })));
    const druhy = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST-podvrh.pdf', HTML], ['fotky', 'TEST.pdf', PDF]] })));
    expect(prvni.body.odmitnuto?.map((o) => o.nazev)).toEqual(['TEST-podvrh.pdf']);
    expect(druhy.body).toEqual(prvni.body);
    expect(t.email.sent).toHaveLength(1);
  });

  it('opakování stejného ID s jinými soubory dostane 409 a původní příloha zůstane beze změny', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const prvni = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST-podvrh.pdf', HTML], ['fotky', 'TEST.pdf', PDF]] })));
    const druhy = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST-nova.jpg', JPG]] })));
    expect(prvni.status).toBe(200);
    expect(prvni.body.odmitnuto?.map((o) => o.nazev)).toEqual(['TEST-podvrh.pdf']);
    expect(druhy.status).toBe(409);
    expect(druhy.body.potvrzenka).toBeUndefined();
    expect(t.bucket.keys('podani/')).toEqual([`podani/priklad/2026-11-28/${id}.json`]);
    const [priloha] = t.bucket.keys('prilohy/');
    expect(priloha).toMatch(new RegExp(`^prilohy/priklad/2026-11-28/${id}/1-[0-9a-f]{64}[.]pdf$`));
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
    expect(t.bucket.data.get(priloha)?.body).toEqual(PDF);
    expect(t.email.sent).toHaveLength(1);
  });

  it('souběh stejného ID s jiným obsahem: přílohy vítěze se nepřepíšou', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const A = T.encode('%PDF-1.4 TEST-A');
    const B = T.encode('%PDF-1.4 TEST-B');
    const [ra, rb] = await Promise.all([t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', A]] })), t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', B]] }))]);
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    const [zaznam] = t.bucket.keys('podani/');
    const [{ klic }] = t.bucket.json(zaznam).prilohy;
    const ulozeno = ra.status === 200 ? A : B;
    expect(t.bucket.data.get(klic)?.body).toEqual(ulozeno);
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].attachments?.[0].content).toEqual(ulozeno);
  });

  it('souběh stejného ID: e-mail a R2 mají stejné bajty i při odlišném pořadí zápisů', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const klic = `podani/priklad/2026-11-28/${id}.json`;
    const put = t.bucket.put.bind(t.bucket);
    const novePDF = T.encode('%PDF-1.4 JINÉ');
    let druhy: Awaited<ReturnType<typeof odpoved>> | undefined;
    t.bucket.put = async (key, body, opts) => {
      if (key === klic) {
        t.bucket.put = put;
        // První pokus uložil soubor. Druhý dokončí zápis záznamu dřív.
        druhy = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', novePDF]] })));
      }
      return put(key, body, opts);
    };

    const prvni = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(prvni.status).toBe(409);
    expect(prvni.body.potvrzenka).toBeUndefined();
    expect(druhy).toEqual({ status: 200, body: { potvrzenka: id.slice(0, 12) } });
    expect(t.bucket.keys('podani/')).toEqual([klic]);
    const [{ klic: priloha }] = t.bucket.json(klic).prilohy;
    expect(t.bucket.data.get(priloha)?.body).toEqual(novePDF);
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].attachments?.[0].content).toEqual(t.bucket.data.get(priloha)?.body);
    const opakovani = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(opakovani).toEqual(prvni);
    expect(t.email.sent).toHaveLength(1);
  });

  it('ověřený pokus s jinými přílohami nepovýší neověřený záznam', async () => {
    const t = prostredi({ sites: REGISTR });
    const id = ID();
    const put = t.bucket.put.bind(t.bucket);
    t.bucket.put = async (key, body, opts) => {
      if (key.startsWith('podani/')) {
        t.bucket.put = put;
        const prvni = await t.posli(formular({ id, turnstile: 'spotrebovany', soubory: [['fotky', 'TEST.jpg', JPG]] }));
        expect(prvni.status).toBe(200);
      }
      return put(key, body, opts);
    };
    const druhy = await odpoved(await t.posli(formular({ id, soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(druhy.status).toBe(409);
    const [key] = t.bucket.keys('podani/');
    expect(t.bucket.json(key)).toMatchObject({ stav: 'neovereno', prilohy: [{ nazev: 'TEST.jpg' }] });
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].attachments).toBeUndefined();
  });

  it('chyba při čtení přílohy z R2 zachová podání a e-mail odejde bez příloh', async () => {
    const t = prostredi({ sites: REGISTR });
    t.bucket.get = async () => { throw new Error('TEST: čtení z R2 selhalo'); };
    const r = await odpoved(await t.posli(formular({ soubory: [['fotky', 'TEST.pdf', PDF]] })));
    expect(r.status).toBe(200);
    expect(t.bucket.keys('podani/')).toHaveLength(1);
    expect(t.bucket.keys('prilohy/')).toHaveLength(1);
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0].attachments).toBeUndefined();
  });
});
