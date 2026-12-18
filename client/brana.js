/* Klient formulářové brány A. Použití:
   <form data-brana="https://forms.example.com/s/priklad/contact" data-sitekey="0x…" data-email="hello@example.com">…</form>
   <script src="/brana.js" defer></script>
   Angličtina data-brana-jazyk="en", vlastní texty např. data-brana-znovu="Opakovat".
   Volitelně data-stare-koncepty="klic1,klic2" (staré koncepty v localStorage ke smazání)
   a data-prilohy-mb="15" u formuláře s <input type="file"> (limit příloh, stejný jako v registru). */
(function () {
  'use strict';
  var DEN = 24 * 3600 * 1000;
  var tsNacten = null;
  var texty = {
    znovu: ['Zkusit znovu', 'Try again'],
    odesilam: ['Odesílám…', 'Sending…'],
    velikost: ['Přílohy mají dohromady víc než {mb} MB. Zmenšete je, nebo je pošlete na', 'The attachments exceed {mb} MB in total. Reduce their size or email them to'],
    odeslano: ['Děkujeme, odesláno. Potvrzenka: ', 'Thank you. Your receipt number is '],
    odmitnuto: ['. Tyto soubory jsme nepřijali: ', '. We could not accept these files: '],
    zkraceno: ['. Zobrazeno {pocet} z {celkem} nepřijatých souborů', '. Showing {pocet} of {celkem} rejected files'],
    poslete: ['. Pošlete je prosím na ', '. Please email them to '],
    pole: ['Zkontrolujte prosím pole: {pole}. Nebo napište na', 'Please check these fields: {pole}. Or email'],
    ulozeni: ['Podání se nepodařilo uložit. Vyplněná pole a vybrané přílohy zůstaly ve formuláři. Klikněte na Zkusit znovu; stránku zatím nezavírejte, nebo napište na', 'We could not save your submission. Your entries and files are still in the form. Keep this page open and click Try again, or email'],
    chyba: ['Odeslání se nepovedlo.', 'Could not send the form.'],
    sit: ['Odeslání se nepovedlo. Vyplněná pole a vybrané přílohy zůstaly ve formuláři. Zkontrolujte připojení a klikněte na Zkusit znovu; stránku zatím nezavírejte, nebo napište na', 'Could not send the form. Your entries and files are still here. Keep this page open, check your connection and click Try again, or email'],
  };

  function nactiTurnstile() {
    if (!tsNacten)
      tsNacten = new Promise(function (ok) {
        if (window.turnstile) return ok();
        var s = document.createElement('script');
        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        s.async = true;
        s.onload = function () { ok(); };
        s.onerror = function () { ok(); };
        document.head.appendChild(s);
      });
    return tsNacten;
  }
  function cekej(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }
  function ulozeni(fn) { try { return fn(); } catch (e) { return null; } }

  function stavPrvek(form) {
    var el = form.querySelector('[data-brana-stav]');
    if (!el) { el = document.createElement('div'); el.setAttribute('data-brana-stav', ''); form.appendChild(el); }
    el.setAttribute('role', 'status');
    return el;
  }

  function zapoj(form) {
    var adresa = form.getAttribute('data-brana');
    var email = form.getAttribute('data-email') || '';
    var jazyk = form.getAttribute('data-brana-jazyk') === 'en' ? 1 : 0;
    function t(k) { return form.getAttribute('data-brana-' + k) || texty[k][jazyk]; }
    var klic = 'brana:' + adresa;
    var id = crypto.randomUUID();
    var widget = null;
    var odesila = false;

    // Staré koncepty z localStorage pryč, localStorage se dál nepoužívá.
    ulozeni(function () {
      var stare = (form.getAttribute('data-stare-koncepty') || '').split(',').filter(Boolean);
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var k = localStorage.key(i);
        if (k && (k.indexOf('brana:') === 0 || stare.indexOf(k) >= 0)) localStorage.removeItem(k);
      }
    });

    // Past fg_hp, mimo obrazovku a mimo automatické vyplňování.
    if (!form.querySelector('[name="fg_hp"]')) {
      var hp = document.createElement('input');
      hp.type = 'text'; hp.name = 'fg_hp'; hp.tabIndex = -1; hp.autocomplete = 'off';
      hp.setAttribute('aria-hidden', 'true');
      hp.style.cssText = 'position:absolute;left:-10000px;width:1px;height:1px;opacity:0';
      form.appendChild(hp);
    }

    function snimek() {
      var pole = {}, soubory = [], polozky = [];
      new FormData(form).forEach(function (v, k) {
        if (typeof v === 'string') {
          if (k === 'cf-turnstile-response') return;
          pole[k] = k in pole ? pole[k] + ', ' + v : v;
        } else {
          if (!v.name && !v.size) return;
          soubory.push([k, v]);
        }
        polozky.push(k, v);
      });
      return { pole: pole, soubory: soubory, polozky: polozky };
    }
    // Rozepsané údaje jen v sessionStorage, nejvýš 24 h od posledního uložení, i v otevřené kartě.
    var koncept = ulozeni(function () { return JSON.parse(sessionStorage.getItem(klic) || 'null'); });
    var expirace = null;
    function smazKoncept() { ulozeni(function () { sessionStorage.removeItem(klic); }); }
    if (koncept && koncept.d && Date.now() >= koncept.t && Date.now() - koncept.t < DEN) {
      if (koncept.id) id = koncept.id;
      Object.keys(koncept.d).forEach(function (k) {
        var el = form.elements.namedItem(k);
        if (!el) return;
        if (!el.tagName) { if (el[0] && el[0].type === 'radio') el.value = koncept.d[k]; } // skupina radio
        else if (el.type === 'checkbox' || el.type === 'radio') el.checked = el.value === koncept.d[k];
        else el.value = koncept.d[k];
      });
      expirace = setTimeout(smazKoncept, DEN - (Date.now() - koncept.t));
    } else smazKoncept();
    function ulozKoncept(pole) {
      var d = Object.assign({}, pole); delete d.fg_hp;
      ulozeni(function () { sessionStorage.setItem(klic, JSON.stringify({ t: Date.now(), d: d, id: id })); });
      clearTimeout(expirace); expirace = setTimeout(smazKoncept, DEN);
    }
    form.addEventListener('input', function () { ulozKoncept(snimek().pole); });

    var sitekey = form.getAttribute('data-sitekey');
    if (sitekey)
      nactiTurnstile().then(function () {
        if (!window.turnstile) { sitekey = ''; return; }
        var box = form.querySelector('[data-brana-turnstile]');
        if (!box) {
          box = document.createElement('div');
          var tlacitko = form.querySelector('[type="submit"]');
          if (tlacitko) tlacitko.parentNode.insertBefore(box, tlacitko);
          else form.appendChild(box);
        }
        widget = window.turnstile.render(box, { sitekey: sitekey });
      }).catch(function () { sitekey = ''; });
    async function token() {
      for (var konec = Date.now() + 3000; sitekey; await cekej(100)) {
        var t = window.turnstile && widget !== null ? ulozeni(function () { return window.turnstile.getResponse(widget); }) : '';
        if (t || Date.now() >= konec) return t || '';
      }
      return '';
    }

    // Chyba vždy s e-mailem webu a tlačítkem Zkusit znovu s aktuálními poli.
    function chyba(el, text) {
      el.textContent = text + ' ';
      if (email) {
        var a = el.appendChild(document.createElement('a'));
        a.href = 'mailto:' + email; a.textContent = email;
      }
      var b = el.appendChild(document.createElement('button'));
      b.type = 'button'; b.textContent = t('znovu');
      b.addEventListener('click', odesli);
    }

    async function odesli() {
      if (odesila) return;
      odesila = true;
      var el = stavPrvek(form), tlacitko = form.querySelector('[type="submit"]');
      el.textContent = t('odesilam');
      if (tlacitko) tlacitko.disabled = true;
      try {
        // Přílohy: multipart s JSON v části `data`, jinak čistý JSON. Velikost hlídá i server.
        var odesilane = snimek(), soubory = odesilane.soubory;
        var mb = Number(form.getAttribute('data-prilohy-mb') || 0);
        if (mb && soubory.reduce(function (s, x) { return s + x[1].size; }, 0) > mb * 1048576)
          return chyba(el, t('velikost').replace('{mb}', mb));
        ulozKoncept(odesilane.pole);
        var telo = JSON.stringify({ id: id, turnstile: await token(), stranka: location.origin + location.pathname, pole: odesilane.pole });
        var fd = soubory.length ? new FormData() : null;
        if (fd) { fd.append('data', telo); soubory.forEach(function (x) { fd.append(x[0], x[1], x[1].name); }); }
        var res = await fetch(adresa, fd ? { method: 'POST', body: fd } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: telo });
        var odp = await res.json().catch(function () { return {}; });
        if (res.ok && odp.potvrzenka) {
          var seznam = odp.odmitnuto || [];
          var upozorneni = odp.odmitnutoCelkem > seznam.length
            ? t('zkraceno').replace('{pocet}', seznam.length).replace('{celkem}', odp.odmitnutoCelkem) : '';
          el.textContent = t('odeslano') + odp.potvrzenka +
            (seznam.length ? t('odmitnuto') + seznam.map(function (o) { return o.nazev + ' (' + o.duvod + ')'; }).join(', ') : '') +
            upozorneni + (seznam.length || upozorneni ? t('poslete') + email + '.' : '');
          id = crypto.randomUUID(); // další podání bez obnovení stránky je nové podání
          var ted = snimek();
          // Porovnáváme i samotné objekty File, aby výměna za stejnojmenný soubor nezanikla.
          if (ted.polozky.length === odesilane.polozky.length && ted.polozky.every(function (v, i) { return v === odesilane.polozky[i]; })) {
            clearTimeout(expirace); smazKoncept();
            form.reset();
          } else ulozKoncept(ted.pole);
        } else if (res.status === 409 && odp.kod === 'kolize-id') {
          id = crypto.randomUUID();
          ulozKoncept(snimek().pole);
          chyba(el, odp.chyba);
        } else if (res.status === 422) chyba(el, t('pole').replace('{pole}', function () { return (odp.pole || []).join(', '); }));
        else if (res.status === 503) chyba(el, t('ulozeni'));
        else chyba(el, odp.chyba || t('chyba'));
      } catch (e) {
        chyba(el, t('sit'));
      } finally {
        odesila = false;
        if (tlacitko) tlacitko.disabled = false;
        if (window.turnstile && widget !== null) ulozeni(function () { window.turnstile.reset(widget); });
      }
    }
    form.addEventListener('submit', function (e) { e.preventDefault(); odesli(); });
  }

  function start() { document.querySelectorAll('form[data-brana]').forEach(zapoj); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
