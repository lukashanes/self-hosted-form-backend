# Site configuration

[Česky](#nastavení-webu) · [Operations](../docs/OPERATIONS.md)

Start with [priklad.json](priklad.json) for a contact form. [skola.json](skola.json) adds confirmations, copies, spreadsheet settings, colors, labels and display values. The [example Worker](worker.ts) uses the entire sample registry in [index.ts](index.ts). For one site, the Worker in the quick start reads JSON text from `WEB_JSON`. The Node server reads a file path instead. Store only binding names in the JSON.

The default language is Czech. Set `"jazyk": "en"` for English responses and messages. Supply your own translations for site-specific text and override individual [dictionary entries](../src/jadro/texty.ts) in `texty`. The JSON fragment below shows overrides. Keep the placeholders intact. The browser uses `data-brana-jazyk="en"` on the form and accepts overrides such as `data-brana-znovu="Retry"`.

Use positive integers in `limity`. The table below lists defaults. Daily limits use Prague time. `potvrzeni` and `naAdresu` cap total and per-address visitor confirmations. `tabulka` limits spreadsheet writes. Emergency quotas cap outstanding copies by intake date and original verification status. Recovery frees slots for reuse that same day. The JSON body limit `telo` is in bytes and can only be reduced. `ip` counts requests per minute on the server. `LIMIT_IP` takes precedence.

# Nastavení webu

[priklad.json](priklad.json) je jednoduchý kontakt na `example.com`. [skola.json](skola.json) ukazuje potvrzení, kopii, Tabulku, vlastní barvy, popisky a významy voleb. Všech devět ukázkových webů používá [stejnou kontrolu](../src/jadro/nastaveni.ts) jako server.

Každý web má jeden soubor `{id}.json`. Pro Worker ho importujte v [index.ts](index.ts) a přidejte do pole pro `overWeby`. [worker.ts](worker.ts) je vstup příkladu. Na serveru nastavte `WEB_JSON` přímo na jeden soubor. Do JSON patří jen názvy vazeb, žádné klíče.

## Texty

Výchozí jazyk je `cs`. Po nastavení `"jazyk": "en"` jsou odpovědi a e-maily anglicky. Vlastní názvy, popisky, hodnoty voleb a texty potvrzení vyplňte v jazyce webu. Jednotlivé položky [slovníku](../src/jadro/texty.ts) lze přepsat v `texty`. Značky v závorkách se doplní až při sestavení zprávy.

```json
{
  "jazyk": "en",
  "texty": {
    "predmet": "{web} / {formular} – {kontakt}",
    "pozdrav": "Hello!",
    "pole": "Please check your answers."
  },
  "limity": { "emaily": 120, "neoverene": 10 }
}
```

Ukázka je část souboru webu. Klientský skript funguje i bez odpovědi serveru, proto jeho jazyk určuje atribut formuláře `data-brana-jazyk="en"`. Vlastní text tlačítka nastaví třeba `data-brana-znovu="Retry"`. Další názvy jsou v `texty` na začátku [brana.js](../client/brana.js).

## Výchozí limity

| Volba | Výchozí hodnota | Význam |
| --- | ---: | --- |
| `podani` | 1000 | Po dosažení kvóty se dál přijímají jen ověřená podání. |
| `emaily`, `neoverene` | 200, 20 | E-maily týmu celkem a z toho neověřené. |
| `prilohy` | 20 | Neověřená podání s přílohami. |
| `potvrzeni`, `naAdresu` | 100, 2 | Potvrzení návštěvníkům celkem a na adresu. |
| `tabulka` | 200 | Zápisy do Tabulky. |
| `zalohaOverene`, `zalohaNeoverene` | 1000, 200 | Současně čekající kopie podle dne příjmu a původního ověření. Obnova místo uvolní i během téhož dne. |
| `telo` | 32768 | Bajty JSON na požadavek. Lze jen snížit. |
| `ip` | 30 | Požadavky za minutu na serveru. Proměnná `LIMIT_IP` má přednost. |

Denní limity od `podani` po `tabulka` se řídí pražským časem. Zadávejte kladná celá čísla. Přílohy jednoho podání omezuje `files` u formuláře, nejvýš 18 MiB celkem.
