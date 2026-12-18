// T17 a pravidla klienta: nové ID po potvrzence, sessionStorage, localStorage, Zkusit znovu.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { REGISTR_S_PRILOHAMI, prostredi } from './fakes';

const KLIENT = readFileSync('client/brana.js', 'utf8');
const HTML = `<!doctype html><meta charset="utf-8"><title>TEST</title>
<form data-brana="https://forms.example.com/s/priklad/contact" data-email="hello@example.com" data-stare-koncepty="odber-draft">
<input name="name" required><input name="email"><textarea name="message"></textarea>
<select name="tema"><option value="a">A</option><option value="b">B</option></select><input type="radio" name="r" value="x"><input type="radio" name="r" value="y">
<button type="submit">Odeslat</button><div data-brana-stav></div></form>
<script src="/brana.js"></script>`;

/** Prohlížeč posílá podání skutečnému handleru brány s falešným R2 a poštou. Kód v `odpovedi` vrátí místo handleru. */
async function stranka(page: Page, odpovedi: number[] = [], html = HTML) {
  const t = prostredi({ sites: REGISTR_S_PRILOHAMI });
  const prijato: { id: string; pole: Record<string, string> }[] = [];
  await page.context().route('**/*', (r) => r.abort());
  await page.route('https://example.com/**', (r) =>
    r.fulfill(r.request().url().endsWith('/brana.js') ? { body: KLIENT, contentType: 'text/javascript' } : { body: html, contentType: 'text/html' }),
  );
  await page.route('https://forms.example.com/**', async (r) => {
    const q = r.request();
    const ct = q.headers()['content-type'] || '';
    if (q.method() === 'POST') prijato.push(ct.startsWith('multipart/') ? JSON.parse(/name="data"[^{]*({.*?})[^}]*?--/s.exec(q.postData() || '')![1]) : q.postDataJSON());
    const status = q.method() === 'POST' ? odpovedi.shift() : undefined;
    if (status) {
      const chyba = status === 409
        ? { kod: 'kolize-id', chyba: 'Pod tímto ID už bylo přijato jiné podání.' }
        : { chyba: 'Podání se nepodařilo uložit.', email: 'hello@example.com' };
      return r.fulfill({ status, headers: { 'Access-Control-Allow-Origin': 'https://example.com' }, json: chyba });
    }
    const res = await t.posli(new Request(q.url(), { method: q.method(), headers: q.headers(), body: q.postDataBuffer() ?? undefined }));
    await r.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
  });
  await page.goto('https://example.com/kontakt');
  return { prijato, t };
}

test('T17 druhé podání bez obnovení stránky má nové ID a uloží se jako nové podání', async ({ page }) => {
  const { prijato, t } = await stranka(page);
  for (const jmeno of ['TEST-první', 'TEST-druhé']) {
    await page.fill('[name=name]', jmeno);
    await page.fill('[name=email]', 'test@example.com');
    await page.fill('[name=message]', 'TEST zpráva');
    await page.click('[type=submit]');
    await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka: ' + prijato[prijato.length - 1].id.slice(0, 12));
  }
  expect(prijato).toHaveLength(2);
  expect(prijato[1].id).not.toBe(prijato[0].id);
  expect(prijato[0].pole.fg_hp).toBe('');
  const ulozeno = t.bucket.keys('podani/priklad/');
  expect(ulozeno).toHaveLength(2);
  expect(ulozeno.map((k) => t.bucket.json(k).pole.name).sort()).toEqual(['TEST-druhé', 'TEST-první']);
  expect(t.email.sent).toHaveLength(2);
});

const KONCEPT = 'brana:https://forms.example.com/s/priklad/contact';
async function vypln(page: Page, jmeno: string) {
  await page.fill('[name=name]', jmeno);
  await page.fill('[name=email]', 'test@example.com');
  await page.fill('[name=message]', 'TEST zpráva');
}

test('koncept jen v sessionStorage, po potvrzence smazán, staré koncepty z localStorage pryč', async ({ page }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('init')) {
      localStorage.setItem('odber-draft', '{"email":"stary@example.com"}');
      localStorage.setItem('brana:stary', 'x');
      sessionStorage.setItem('init', '1');
    }
  });
  await stranka(page);
  await vypln(page, 'TEST-koncept');
  await page.selectOption('[name=tema]', 'b');
  await page.check('[name=r][value=y]');
  const klice = await page.evaluate(() => ({ session: Object.keys(sessionStorage), local: Object.keys(localStorage) }));
  expect(klice.local).toEqual([]);
  expect(klice.session).toContain(KONCEPT);
  await page.reload();
  await expect(page.locator('[name=name]')).toHaveValue('TEST-koncept');
  await expect(page.locator('[name=tema]')).toHaveValue('b');
  await expect(page.locator('[name=r][value=y]')).toBeChecked();
  await page.click('[type=submit]');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(await page.evaluate((k) => sessionStorage.getItem(k), KONCEPT)).toBeNull();
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
});

test('koncept zmizí po 24 h i v otevřené kartě', async ({ page }) => {
  await page.clock.install();
  await stranka(page);
  await vypln(page, 'TEST-staré');
  expect(await page.evaluate((k) => sessionStorage.getItem(k), KONCEPT)).not.toBeNull();
  await page.clock.fastForward('23:59:00');
  expect(await page.evaluate((k) => sessionStorage.getItem(k), KONCEPT)).not.toBeNull();
  await page.clock.fastForward('00:02:00');
  expect(await page.evaluate((k) => sessionStorage.getItem(k), KONCEPT)).toBeNull();
});

test('chyba ukáže e-mail a Zkusit znovu se stejným ID', async ({ page }) => {
  const { prijato, t } = await stranka(page, [503]);
  await vypln(page, 'TEST-chyba');
  await page.click('[type=submit]');
  const stav = page.locator('[data-brana-stav]');
  await expect(stav).toContainText('Podání se nepodařilo uložit.');
  await expect(stav.locator('a[href="mailto:hello@example.com"]')).toBeVisible();
  await stav.getByRole('button', { name: 'Zkusit znovu' }).click();
  await expect(stav).toContainText('Potvrzenka');
  expect(prijato).toHaveLength(2);
  expect(prijato[1].id).toBe(prijato[0].id);
  expect(t.bucket.keys('podani/')).toHaveLength(1);
});

test('výpadek R2: chyba je jasná, text i vybraná příloha zůstanou pro opakování', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit v Playwrightu nepředá zachycené síti obsah vybraného souboru');
  await turnstile(page);
  const { prijato, t } = await stranka(page, [503], HTML_PRILOHY);
  await vypln(page, 'TEST-opakování');
  await page.setInputFiles('[name=fotky]', { name: 'TEST-zavada.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 TEST') });
  await page.click('[type=submit]');
  const stav = page.locator('[data-brana-stav]');
  await expect(stav).toContainText('Vyplněná pole a vybrané přílohy zůstaly ve formuláři.');
  await expect(page.locator('[name=name]')).toHaveValue('TEST-opakování');
  expect(await page.locator('[name=fotky]').evaluate((i) => (i as unknown as { files: { length: number } }).files.length)).toBe(1);
  const koncept = await page.evaluate((k) => JSON.parse(sessionStorage.getItem(k) || 'null'), 'brana:https://forms.example.com/s/priklad/porucha');
  expect(koncept.d.name).toBe('TEST-opakování');
  await stav.getByRole('button', { name: 'Zkusit znovu' }).click();
  await expect(stav).toContainText('Potvrzenka');
  expect(prijato).toHaveLength(2);
  expect(prijato[1].id).toBe(prijato[0].id);
  expect(t.bucket.keys('podani/priklad/')).toHaveLength(1);
  expect(t.bucket.keys('prilohy/priklad/')).toHaveLength(1);
});

test('po kolizi ID klient zachová údaje a tlačítko Zkusit znovu odešle nové ID', async ({ page }) => {
  const { prijato, t } = await stranka(page, [409]);
  await vypln(page, 'TEST-kolize');
  await page.click('[type=submit]');
  const stav = page.locator('[data-brana-stav]');
  await expect(stav).toContainText('Pod tímto ID už bylo přijato jiné podání.');
  await expect(page.locator('[name=name]')).toHaveValue('TEST-kolize');
  await stav.getByRole('button', { name: 'Zkusit znovu' }).click();
  await expect(stav).toContainText('Potvrzenka');
  expect(prijato).toHaveLength(2);
  expect(prijato[1].id).not.toBe(prijato[0].id);
  expect(prijato[1].pole).toEqual(prijato[0].pole);
  expect(t.bucket.keys('podani/')).toHaveLength(1);
});

test('chyba 422 má e-mail a Zkusit znovu s opravenými poli', async ({ page }) => {
  const { prijato, t } = await stranka(page);
  await page.fill('[name=name]', 'TEST-422');
  await page.click('[type=submit]');
  const stav = page.locator('[data-brana-stav]');
  await expect(stav).toContainText('Zkontrolujte prosím pole: message, email');
  await expect(stav.locator('a[href="mailto:hello@example.com"]')).toBeVisible();
  await page.fill('[name=email]', 'test@example.com');
  await page.fill('[name=message]', 'TEST oprava');
  await stav.getByRole('button', { name: 'Zkusit znovu' }).click();
  await expect(stav).toContainText('Potvrzenka');
  expect(prijato[1].id).toBe(prijato[0].id);
  expect(t.bucket.keys('podani/')).toHaveLength(1);
});

const HTML_PRILOHY = `<!doctype html><meta charset="utf-8"><title>TEST</title>
<form data-brana="https://forms.example.com/s/priklad/porucha" data-sitekey="TEST" data-email="hello@example.com" data-prilohy-mb="1">
<input name="name" required><input name="email"><textarea name="message"></textarea><input type="file" name="fotky" multiple>
<button type="submit">Odeslat</button><div data-brana-stav></div></form>
<script src="/brana.js"></script>`;
const soubor = (name: string, obsah: string | number[], mimeType = 'application/octet-stream') => ({
  name, mimeType, buffer: typeof obsah === 'string' ? Buffer.from(obsah) : Buffer.from(obsah),
});
const PDF = soubor('TEST-zavada.pdf', '%PDF-1.4 TEST', 'application/pdf');
const JPG = soubor('TEST-foto.jpg', [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3], 'image/jpeg');
/** Turnstile vrátí platný token, podání je ověřené a přílohy jdou i do e-mailu. */
const turnstile = (page: Page) =>
  page.addInitScript(() => {
    (globalThis as unknown as { turnstile: unknown }).turnstile = { render: () => 1, getResponse: () => 'platny', reset: () => {} };
  });
// Přenos souborů ve WebKitu ověřte samostatně v izolovaném prostředí.
const BEZ_WEBKITU = 'WebKit v Playwrightu nepředá zachycenému požadavku obsah souborů.';

test('vypnuté pole ani vypnutý fieldset neodešlou soubor', async ({ page }) => {
  await turnstile(page);
  const { t } = await stranka(page, [], HTML_PRILOHY.replace('<button', '<fieldset><input type="file" name="dalsi"></fieldset><button'));
  await vypln(page, 'TEST');
  await page.setInputFiles('[name=fotky]', PDF);
  await page.setInputFiles('[name=dalsi]', JPG);
  await page.evaluate(`document.querySelector('[name=fotky]').disabled = document.querySelector('fieldset').disabled = true`);
  const pozadavek = page.waitForRequest(q => q.method() === 'POST');
  await page.click('[type=submit]');
  expect((await pozadavek).headers()['content-type']).toBe('application/json');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(t.bucket.keys('prilohy/')).toHaveLength(0);
});

test('Turnstile u tlačítka v obalu předá token', async ({ page }) => {
  await turnstile(page);
  const html = HTML_PRILOHY.replace('<button', '<div><button').replace('</button>', '</button></div>');
  const { t } = await stranka(page, [], html);
  await vypln(page, 'TEST');
  await page.click('[type=submit]');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(t.bucket.json(t.bucket.keys('podani/')[0]).stav).toBe('overeno');
});

test('výjimka při vykreslení Turnstile nezastaví podání ani neunikne do stránky', async ({ page }) => {
  let chyby = 0;
  page.on('pageerror', () => chyby++);
  await page.addInitScript(`window.turnstile = { render() { throw Error('TEST'); } };`);
  const { t } = await stranka(page, [], HTML_PRILOHY);
  await vypln(page, 'TEST');
  await page.click('[type=submit]');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(t.bucket.json(t.bucket.keys('podani/')[0]).stav).toBe('neovereno');
  expect(chyby).toBe(0);
});

test('změna textu při čekání na odpověď zůstane v konceptu s novým ID', async ({ page }) => {
  const { prijato } = await stranka(page);
  let pokracuj!: () => void;
  const cekani = new Promise<void>(resolve => { pokracuj = resolve; });
  await page.route('https://forms.example.com/**', async r => {
    if (r.request().method() === 'POST') await cekani;
    await r.fallback();
  });
  await vypln(page, 'TEST');
  const pozadavek = page.waitForRequest(q => q.method() === 'POST');
  await page.click('[type=submit]');
  await pozadavek;
  await page.fill('[name=message]', 'TEST doplnění');
  pokracuj();
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(await page.inputValue('[name=message]')).toBe('TEST doplnění');
  expect(prijato[0].pole.message).toBe('TEST zpráva');
  const koncept = await page.evaluate(k => JSON.parse(sessionStorage.getItem(k) || 'null'), KONCEPT);
  expect(koncept.d.message).toBe('TEST doplnění');
  expect(koncept.id).not.toBe(prijato[0].id);
  await page.reload();
  await page.click('[type=submit]');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(prijato[1].id).toBe(koncept.id);
  expect(prijato[1].pole.message).toBe('TEST doplnění');
});

test('snímek před Turnstile zachová původní text i soubor a nesmaže novější výběr', async ({ page }) => {
  await page.addInitScript(`
    window.turnstile = { render: () => 1, getResponse: () => window.token, reset() {} };
    window.fetch = async (_, { body }) => {
      window.odeslano = [JSON.parse(body.get('data')).pole.message, body.get('fotky').name];
      return Response.json({ potvrzenka: 'TEST' });
    };`);
  await stranka(page, [], HTML_PRILOHY);
  await vypln(page, 'TEST');
  await page.setInputFiles('[name=fotky]', PDF);
  await page.click('[type=submit]');
  await page.fill('[name=message]', 'TEST doplnění');
  await page.setInputFiles('[name=fotky]', JPG);
  await page.evaluate('window.token = "platny"');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(await page.evaluate('window.odeslano')).toEqual(['TEST zpráva', PDF.name]);
  expect(await page.inputValue('[name=fotky]')).toContain(JPG.name);

  await page.evaluate('window.token = ""');
  await page.click('[type=submit]');
  await page.setInputFiles('[name=fotky]', PDF);
  await page.evaluate('window.token = "platny"');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(await page.evaluate('window.odeslano')).toEqual(['TEST doplnění', JPG.name]);
  expect(await page.inputValue('[name=fotky]')).toContain(PDF.name);

  await page.click('[type=submit]');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka');
  expect(await page.inputValue('[name=fotky]')).toBe('');
});

test('zkrácená potvrzenka upozorní na celkový počet odmítnutých příloh', async ({ page }) => {
  await page.addInitScript(`window.fetch = async () => Response.json({
    potvrzenka: 'TEST', odmitnuto: [{ nazev: 'TEST.pdf', duvod: 'typ' }], odmitnutoCelkem: 8
  });`);
  await stranka(page);
  await vypln(page, 'TEST');
  await page.click('[type=submit]');
  const stav = page.locator('[data-brana-stav]');
  await expect(stav).toContainText('TEST.pdf');
  expect(await stav.textContent()).toContain('Zobrazeno 1 z 8');
});

test('přílohy: nahrané soubory dojdou do úložiště i do e-mailu, formulář se vyprázdní', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', BEZ_WEBKITU);
  await turnstile(page);
  const { prijato, t } = await stranka(page, [], HTML_PRILOHY);
  await vypln(page, 'TEST-přílohy');
  await page.setInputFiles('[name=fotky]', [PDF, JPG]);
  await page.click('[type=submit]');
  await expect(page.locator('[data-brana-stav]')).toContainText('Potvrzenka: ' + prijato[0].id.slice(0, 12));
  expect(t.bucket.keys('prilohy/priklad/')).toHaveLength(2);
  expect(t.email.sent[0].attachments!.map((a) => a.filename)).toEqual(['TEST-zavada.pdf', 'TEST-foto.jpg']);
  expect(await page.locator('[name=fotky]').evaluate((i) => (i as unknown as { files: { length: number } }).files.length)).toBe(0);
});

test('přílohy: nad limit MB klient nic neodešle a ukáže e-mail', async ({ page }) => {
  const { prijato } = await stranka(page, [], HTML_PRILOHY);
  await vypln(page, 'TEST-velké');
  await page.setInputFiles('[name=fotky]', [soubor('TEST-velke.pdf', '%PDF-' + 'x'.repeat(1100000), 'application/pdf')]);
  await page.click('[type=submit]');
  const stav = page.locator('[data-brana-stav]');
  await expect(stav).toContainText('víc než 1 MB');
  await expect(stav.locator('a[href="mailto:hello@example.com"]')).toBeVisible();
  expect(prijato).toHaveLength(0);
});

test('přílohy: soubor s jiným obsahem, než tvrdí přípona, se nepřijme a návštěvník to vidí', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', BEZ_WEBKITU);
  await turnstile(page);
  const { t } = await stranka(page, [], HTML_PRILOHY);
  await vypln(page, 'TEST-podvrh');
  await page.setInputFiles('[name=fotky]', [soubor('TEST-faktura.pdf', '<html>TEST</html>', 'application/pdf'), PDF]);
  await page.click('[type=submit]');
  await expect(page.locator('[data-brana-stav]')).toContainText('Tyto soubory jsme nepřijali: TEST-faktura.pdf');
  expect(t.bucket.keys('prilohy/')).toHaveLength(1);
});

test('přílohy: koncept s polem pro soubor se obnoví bez chyby', async ({ page }) => {
  const chyby: string[] = [];
  page.on('pageerror', (e) => chyby.push(e.message));
  await turnstile(page);
  await stranka(page, [], HTML_PRILOHY);
  await vypln(page, 'TEST-koncept-soubor');
  await page.setInputFiles('[name=fotky]', [PDF]);
  await page.reload();
  await expect(page.locator('[name=name]')).toHaveValue('TEST-koncept-soubor');
  expect(chyby).toEqual([]);
});
