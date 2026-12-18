# How the gateway works

[Česky](ARCHITECTURE.cs.md) · [Quick start](README.md) · [Operations](docs/OPERATIONS.md) · [Threat model](THREAT_MODEL.md)

The gateway receives web forms, stores each submission in a database you operate and then notifies your team. Storage comes first and mail second, so a mail outage does not lose a submission. One instance serves one site. Sites share code, never data.

## The path of a submission

```mermaid
flowchart TD
  F["HTML form + client/brana.js"] -->|"POST /s/{site}/{form}"| K["Checks: origin, size, allowed fields"]
  K --> T{"Turnstile"}
  T -->|passed| V["verified"]
  T -->|"failed, missing or unavailable"| N["unverified"]
  V --> Q["Daily limits, duplicate check"]
  N --> Q
  Q -->|files| S[("Private file storage: R2, disk or S3")]
  Q -->|"submission + jobs, one transaction"| D[("Site database: D1 or PostgreSQL")]
  Q -.->|"database unavailable"| Z["Emergency text copy in file storage"]
  Z -.->|"maintenance, every 10 minutes"| D
  D --> R["HTTP 200 with a receipt"]
  D --> U["Job queue"]
  U --> M["Team mail"]
  U --> P["Optional visitor confirmation"]
  U --> G["Optional Google Sheets row"]
```

1. **Form.** The page contains an ordinary HTML form. The optional client `client/brana.js` adds a UUID, keeps a draft in `sessionStorage` for up to 24 hours, loads Turnstile and offers a retry after an error.
2. **Checks.** Only the listed HTTPS hosts, forms and fields are accepted. The body is read with a hard byte limit, even without `Content-Length`. File types are recognized by content.
3. **Verification.** Turnstile changes the state of a submission, it does not block it. Unverified submissions are stored, but their mail has a lower daily limit and never carries attachments.
4. **Storage.** Files are stored first. The submission and its jobs are then written in one transaction. The same ID with the same content is a duplicate, the same ID with different content returns 409.
5. **Response.** The visitor receives a receipt once the submission is stored. The receipt does not prove that mail was delivered.
6. **Jobs.** Mail and the spreadsheet row run after the response. Failed jobs are retried by scheduled maintenance and eventually deferred for a person to resolve.
7. **Outage.** If the database is unavailable, a limited text copy without attachments goes to file storage. Maintenance moves it into the database later.

## What it connects to

| Service | Cloudflare Worker | Your own server | Required |
| --- | --- | --- | --- |
| Runtime | Workers, [src/beh/vydani.ts](src/beh/vydani.ts) | Node.js 24, [src/beh/spust.ts](src/beh/spust.ts) | yes |
| Database | D1, one per site | PostgreSQL, one per site | yes |
| Files, emergency copies, daily markers | private R2 bucket | disk or S3-compatible storage | yes |
| Outgoing mail | Email Sending binding | SMTP with TLS | yes |
| Maintenance | Cron Trigger every 10 minutes | timer inside the process | yes |
| Anti-spam | Cloudflare Turnstile | not connected yet, every submission is unverified | recommended |
| Spreadsheet copy | Google Apps Script over HTTPS, signed with HMAC | the same | no |
| Your website | HTTPS `POST` from the listed hosts | the same, behind a TLS proxy | yes |

Nothing else is contacted at runtime. There is no telemetry and no central service.

## Where things are in the code

| Directory | Responsibility |
| --- | --- |
| [src/jadro](src/jadro) | Core without any platform: input checks, limits, texts, types, site configuration |
| [src/antispam](src/antispam) | Turnstile verification |
| [src/uloziste](src/uloziste) | D1 and PostgreSQL behind one interface, queue, limits, duplicates, recovery |
| [src/soubory](src/soubory) | R2, disk and S3 behind one interface, emergency copies |
| [src/posta](src/posta) | Team mail, confirmations, templates, SMTP |
| [src/beh](src/beh) | Entry points: Worker, server, maintenance, spreadsheet adapter |
| [client](client) | Browser client without dependencies |
| [migrations-web](migrations-web), [migrations-postgres](migrations-postgres) | Database schema |
| [nastroje](nastroje) | Backup, transfer, signed releases and updates |
| [priklad](priklad) | Sample site configurations |

Identifiers are in Czech. The most common ones are:

| Word | Meaning | Word | Meaning |
| --- | --- | --- | --- |
| `podani` | submission | `ukol` | job |
| `formular` | form | `uloziste` | storage |
| `pole` | fields | `soubory`, `prilohy` | files, attachments |
| `overeno` / `neovereno` | verified / unverified | `nouzova` | emergency |
| `potvrzenka` | receipt | `potvrzeni` | visitor confirmation |
| `odbav` | process the queue | `uklid` | cleanup |
| `totoznost` | identity of a database and its files | `posta` | mail |

## Data and retention

A submission row expires 1,095 days after receipt and takes its recorded attachments with it. Daily counters are kept for 90 days. Cleanup runs in batches during maintenance, so deletion is not immediate. Mailboxes, spreadsheets, backups and file-storage markers need their own retention rules.

The database and the file store carry the same identity marker. Scheduled maintenance compares both and, on a mismatch, stops processing and alerts the administrator. During live D1 intake the Worker checks the R2 UUID before writing attachments and caches successful checks for 30 seconds per binding pair. A UUID mismatch returns 503 and alerts the administrator. The Worker writes no emergency copy to that bucket.

## Storage modes

A new installation uses the mode `nove`: the site database is authoritative. The modes `stare`, `dvoji-stare` and `dvoji-nove` exist for moving an older R2-only installation step by step with a way back. You do not need them for a new site, but **set `PRECHOD_<ID>` to `nove` explicitly**, because a missing value selects the legacy path.
