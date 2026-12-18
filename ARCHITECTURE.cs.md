# Jak brána funguje

[English](ARCHITECTURE.md) · [Rychlý začátek](README.cs.md) · [Provoz](docs/OPERATIONS.md) · [Model hrozeb](THREAT_MODEL.md)

Brána přijímá formuláře z webu, každé podání uloží do databáze, kterou provozujete vy, a potom dá vědět týmu. Nejdřív se ukládá, až potom se posílá pošta, takže výpadek pošty o podání nepřipraví. Jedna instance obsluhuje jeden web. Weby sdílejí kód, nikdy data.

## Cesta podání

```mermaid
flowchart TD
  F["HTML formulář + client/brana.js"] -->|"POST /s/{web}/{formular}"| K["Kontrola: původ, velikost, povolená pole"]
  K --> T{"Turnstile"}
  T -->|prošlo| V["ověřené"]
  T -->|"neprošlo, chybí nebo nejde"| N["neověřené"]
  V --> Q["Denní limity, kontrola duplicit"]
  N --> Q
  Q -->|přílohy| S[("Neveřejné soubory: R2, disk nebo S3")]
  Q -->|"podání + úkoly v jedné transakci"| D[("Databáze webu: D1 nebo PostgreSQL")]
  Q -.->|"databáze nejde"| Z["Nouzová textová kopie v souborech"]
  Z -.->|"údržba každých 10 minut"| D
  D --> R["HTTP 200 s potvrzenkou"]
  D --> U["Fronta úkolů"]
  U --> M["E-mail týmu"]
  U --> P["Volitelné potvrzení návštěvníkovi"]
  U --> G["Volitelný řádek v Google Tabulce"]
```

1. **Formulář.** Na stránce je běžný HTML formulář. Volitelný klient `client/brana.js` přidá UUID, drží koncept v `sessionStorage` nejvýš 24 hodin, načte Turnstile a po chybě nabídne opakování.
2. **Kontrola.** Projdou jen uvedené domény HTTPS, formuláře a pole. Tělo se čte s tvrdým limitem bajtů i bez `Content-Length`. Typ souboru se pozná podle obsahu.
3. **Ověření.** Turnstile mění stav podání, příjem nezastaví. Neověřené podání se uloží, jeho e-mail má ale nižší denní limit a nikdy nenese přílohy.
4. **Uložení.** Nejdřív se uloží soubory, potom v jedné transakci podání a jeho úkoly. Stejné ID se stejným obsahem je duplicita, stejné ID s jiným obsahem vrátí 409.
5. **Odpověď.** Návštěvník dostane potvrzenku, až když je podání uložené. Potvrzenka nedokazuje doručení e-mailu.
6. **Úkoly.** E-mail a řádek v tabulce se vyřizují po odpovědi. Co se nepovede, opakuje pravidelná údržba a nakonec odloží k ručnímu řešení.
7. **Výpadek.** Když databáze nejde, uloží se do souborů omezená textová kopie bez příloh. Údržba ji později převede do databáze.

## Na co je napojená

| Služba | Cloudflare Worker | Vlastní server | Povinné |
| --- | --- | --- | --- |
| Běh | Workers, [src/beh/vydani.ts](src/beh/vydani.ts) | Node.js 24, [src/beh/spust.ts](src/beh/spust.ts) | ano |
| Databáze | D1, jedna na web | PostgreSQL, jedna na web | ano |
| Soubory, nouzové kopie, denní značky | neveřejné R2 | disk nebo úložiště kompatibilní s S3 | ano |
| Odchozí pošta | vazba Email Sending | SMTP s TLS | ano |
| Údržba | Cron Trigger každých 10 minut | časovač uvnitř procesu | ano |
| Antispam | Cloudflare Turnstile | zatím nezapojený, každé podání je neověřené | doporučené |
| Kopie do tabulky | Google Apps Script přes HTTPS, podpis HMAC | stejně | ne |
| Váš web | HTTPS `POST` z uvedených domén | stejně, za proxy s TLS | ano |

Nic dalšího brána za běhu nekontaktuje. Neposílá telemetrii a nemá žádnou centrální službu.

## Co je kde v kódu

| Složka | Za co odpovídá |
| --- | --- |
| [src/jadro](src/jadro) | Jádro nezávislé na platformě: kontrola vstupu, limity, texty, typy, nastavení webu |
| [src/antispam](src/antispam) | Ověření Turnstile |
| [src/uloziste](src/uloziste) | D1 a PostgreSQL za jedním rozhraním, fronta, limity, duplicity, obnova |
| [src/soubory](src/soubory) | R2, disk a S3 za jedním rozhraním, nouzové kopie |
| [src/posta](src/posta) | E-mail týmu, potvrzení, šablony, SMTP |
| [src/beh](src/beh) | Vstupy: Worker, server, údržba, zápis do tabulky |
| [client](client) | Klient do prohlížeče bez závislostí |
| [migrations-web](migrations-web), [migrations-postgres](migrations-postgres) | Schéma databáze |
| [nastroje](nastroje) | Zálohy, přenos, podepsaná vydání a aktualizace |
| [priklad](priklad) | Ukázková nastavení webů |

## Data a doba uložení

Podání vyprší 1 095 dní po přijetí a s ním i jeho zapsané přílohy. Denní počty se drží 90 dní. Úklid běží po dávkách při údržbě, mazání tedy není okamžité. Schránky, tabulky, zálohy a značky v souborech potřebují vlastní pravidla.

Databáze i úložiště souborů nesou stejnou značku totožnosti. Pravidelná údržba obě porovná, při neshodě zpracování zastaví a upozorní správce. Při živém příjmu do D1 Worker před zápisem příloh ověří také UUID v R2. Úspěšnou kontrolu dvojice vazeb si pamatuje 30 sekund. Při neshodě UUID vrátí 503, upozorní správce a do R2 neuloží ani nouzovou kopii.

## Režimy úložiště

Nová instalace používá režim `nove`: rozhoduje databáze webu. Režimy `stare`, `dvoji-stare` a `dvoji-nove` slouží k postupnému přechodu starší instalace, která měla podání jen v R2, s možností návratu. Pro nový web je nepotřebujete. **`PRECHOD_<ID>` ale nastavte výslovně na `nove`**, protože chybějící hodnota zapne starou cestu.
