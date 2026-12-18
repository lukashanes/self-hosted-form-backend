# Formulářový backend na vlastním hostingu

[English](README.md) · [Jak funguje](ARCHITECTURE.cs.md) · [Provoz](docs/OPERATIONS.md) · [Model hrozeb](THREAT_MODEL.md) · [Hlášení chyb zabezpečení](SECURITY.md)

Otevřený backend pro formuláře na statických webech a v běžném HTML. Přijme poptávku z kontaktního formuláře, uloží ji do **vaší vlastní databáze**, odfiltruje spam a pošle e-mail týmu. Běží na **Cloudflare Workers** (D1, R2, Turnstile) nebo na **vlastním serveru** v Dockeru (Node.js, PostgreSQL, SMTP).

Hodí se jako vlastní náhrada hostovaných služeb typu Formspree, Getform nebo Netlify Forms, když chcete mít data u sebe.

- Nejdřív ukládá, potom posílá. Výpadek pošty o podání nepřipraví, výpadek databáze kryje omezená nouzová kopie.
- Bezpečné opakování, denní limity, přílohy s kontrolou obsahu, volitelné potvrzení návštěvníkovi a zápis do Google Tabulky.
- Jedna instance a jedna databáze na web. Žádná telemetrie ani centrální služba.
- České a anglické texty. Volitelný [klient](client/brana.js) bez závislostí spravuje ID podání, koncepty a opakování.

> **Náhled.** Jádro pro Cloudflare Workers pochází ze soukromé instalace, která obsluhuje několik ostrých webů. Veřejné balení, verze pro server a nástroje na aktualizace mají skutečného provozu mnohem méně. Stabilní vydání zatím není.

```text
Formulář → POST /s/{web}/{formular} → kontrola původu, velikosti a polí → stav ověření
    ├─ přílohy → soukromé R2 nebo disk/S3
    ├─ podání s úkoly → D1 nebo PostgreSQL → pošta týmu, případně potvrzení a Tabulka
    └─ výpadek databáze → omezená textová záloha v souborech → obnova
```

Po přijetí dostanete HTTP 200 s položkou `potvrzenka` a případně seznamem `odmitnuto`. Při opakování zachovejte UUID i obsah. Změna obsahu pod stejným ID může vrátit 409. Potvrzenka nezaručuje doručení e-mailu. Úkol se může provést opakovaně nebo po chybách zůstat odložený. Brána nemá editor formulářů ani schránku zpráv, neověřuje totožnost návštěvníka a nevyhledává viry v přílohách.

## Místní zkouška

Potřebujete Node.js 24 a npm. Z kořene projektu spusťte

```sh
npm ci
npm test
npm run typecheck
```

Testy používají smyšlené údaje, náhrady služeb a SQLite pro D1. Testy PostgreSQL potřebují místní testovací `TEST_PG_URL`. Prohlížeče se zkoušejí [samostatně](CONTRIBUTING.md).

## Cloudflare Worker

1. Zkopírujte [wrangler.example.jsonc](wrangler.example.jsonc) do `wrangler.local.jsonc`. [Vstup pro jeden web](src/beh/vydani.ts) čte v `WEB_JSON` text s [nastavením example.com](priklad/priklad.json). Názvy prostředků a ID jsou ukázkové.
2. Místní databázi připravte a Worker spusťte následujícími příkazy. Živost zkontrolujte z druhého terminálu.

```sh
npx wrangler d1 migrations apply DB_PRIKLAD --local --config wrangler.local.jsonc
npx wrangler dev --local --config wrangler.local.jsonc
curl http://127.0.0.1:8787/zdravi
```

Cesta příkladu je `/s/priklad/contact`. Pro vlastní instanci připravte samostatnou D1 s [migracemi webu](migrations-web), soukromé R2, Email Sending, ověřeného odesílatele, příjemce, adresu HTTPS a časovač údržby. Klíč Turnstile `TS_PRIKLAD` nastavte soukromě. Před zpřístupněním projděte [přehled vazeb](docs/OPERATIONS.md).

## Server s Docker Compose

1. Zkopírujte [web.example.json](web.example.json) do `web.local.json`. Ukázková cesta je `/s/test/kontakt`. Server má ve výchozím spuštění ověřování vypnuté. Podání jsou neověřená a návštěvník nedostane potvrzovací e-mail.
2. V soukromém prostředí nastavte různá hesla `POSTGRES_PASSWORD` a `BRANA_HESLO`, dále `ADMIN_TO`, `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` a `ZALOHY`. Pro test použijte izolovaný záchytný server SMTP s přímým TLS a AUTH PLAIN. Zálohám vyhraďte soukromou absolutní cestu se zápisem pro UID 1000. Každý web potřebuje vlastní projekt Compose a svazky.
3. Spusťte [Compose](compose.yaml) a ověřte místní službu.

```sh
docker compose config --quiet
docker compose up -d --build
curl http://127.0.0.1:8080/zdravi
```

Očekávejte `{"ok":true}`. Odpověď potvrzuje jen živost procesu. Před zpřístupněním přidejte reverzní proxy s TLS. Skript `brana.js` podává váš web. Do `data-brana` vložte celou cílovou adresu a názvy polí slaďte s JSON. I zkušební POST může vyvolat skutečnou poštu. Příjemce izolujte.

[Licence Apache 2.0](LICENSE) · [Správa projektu](GOVERNANCE.md) · [Změny](CHANGELOG.md)
