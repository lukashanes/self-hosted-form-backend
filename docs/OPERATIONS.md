# Operating one gateway per site

Start with the [quick starts](../README.md). Use a dedicated test instance and a mail sink. Ordinary submissions can send mail even when verification fails. Keep site configuration, actual infrastructure IDs, keys and backups outside version control.

## Configure intake

Keep the order of `fields` stable. Reordering fields changes the submission fingerprint and can cause a submission being retried during the change to be saved twice.

Use [the contact form](../priklad/priklad.json) as a starting point. `id` and the key inside `forms` make the URL. List hostnames without a scheme in `hosts`. Use an authorized `from` on the site's domain or a subdomain. `team` is also a public fallback address. Configure `kopie` sparingly. Each field has a type, required flag and maximum length. Set `jazyk` to `en` for English messages and `data-brana-jazyk="en"` on the browser form. Supply translated titles and option labels yourself. [The larger example](../priklad/skola.json) shows customizations.

The client sends JSON with a UUID `id`, `pole` containing the declared fields, and optionally `stranka` and `turnstile`. File-enabled forms also accept multipart requests with a JSON part named `data` and configured file fields. For example, an isolated contact test uses the HTTPS origin `https://example.com` and the following body at `/s/priklad/contact`.

```json
{"id":"00000000-0000-4000-8000-000000000001","pole":{"name":"TEST-user","email":"test@example.com","message":"TEST-message"}}
```

Use a fresh UUID per new submission. Check the receipt and rejected file list, stored record, queue and test mailbox separately. The first receipt lists all rejected files in `odmitnuto`. If an R2 retry returns a shorter list, the optional `odmitnutoCelkem` gives the total number rejected. Exercise a duplicate, a conflicting retry and a storage outage before accepting traffic.

[Default limits](../src/jadro/limity.ts) include 32 KiB JSON, 200 team messages per day including at most 20 unverified, and a threshold of 1,000 submissions after which unverified requests can be refused. Daily limits follow Prague time. File settings cap total attachments at 18 MiB per submission. Review `limity` and `forms.*.files` for your workload.

The emergency quotas `zalohaOverene` (1,000) and `zalohaNeoverene` (200) count outstanding copies for each site, Prague intake date and original verification status. Recovery frees capacity for another outage on the same day. Deferred legacy D1 rows still count until restored.

## Worker bindings

Use [src/beh/vydani.ts](../src/beh/vydani.ts) with `WEB_JSON` as JSON **text**. Replace the sample's resources before using a hosted instance. For a site ID, uppercase letters and replace hyphens with underscores to form the binding suffix.

| Binding | Purpose |
| --- | --- |
| `DB_PRIKLAD`, `PRECHOD_PRIKLAD` | Dedicated D1 with all `migrations-web` scripts applied in order and mode `nove` for the sample. Omitting the mode selects the legacy storage path. |
| `BUCKET` | Private R2 for files, identity marker and outage copies |
| `EMAIL`, `ADMIN_TO`, `MAIL_FROM` | Email Sending, operator mailbox and system sender |
| `TS_PRIKLAD` | Private Turnstile secret matching the site widget and the `turnstile` configuration name |
| `KONTROLA` | Optional per-instance secret for signed probes, at least 32 random characters |

Schedule `*/10 * * * *` for recovery, queued work and cleanup. The separate `migrations` directory is for legacy R2 backup in D1. Never apply it in place of `migrations-web`. The optional spreadsheet receiver is external. Configure `tabulka.klic` and matching `GS_<key>_URL` and `GS_<key>_HMAC` only after reviewing the data sent by [the adapter](../src/beh/tabulka.ts).

### Legacy R2 and transitions

In `stare` and `dvoji-stare`, concurrent attempts with the same UUID and content on opposite sides of Prague midnight can both pass the duplicate check. Each date has its own conditional object key. Both records and their attachments can remain and count toward separate daily totals. The shared mail marker selects one day for delivery. Compare both records by UUID and digest before correcting reports or replaying mail.

The Worker checks the D1 site and UUID against R2 before live attachment writes and caches successful checks for 30 seconds per binding pair. A UUID mismatch returns 503 and alerts the administrator. Check both bindings before retrying. Automatic imports into D1 stop at 1,095 days from receipt. Set R2 retention separately for submissions and attachments.

Legacy team mail stays in `ceka` during a three-minute claim. The Worker records `ano` after the mail service accepts the message. If the process stops after acceptance and before recording the result, recovery can send again. Check the mailbox and pending claims before rollback. Older Workers understand `ceka` but ignore claim expiry.

## Server and recovery

Compose mounts `WEB_JSON` as a file, initializes PostgreSQL on a fresh volume and runs the service under UID 1000. Use a valid TLS certificate for SMTP (default port 465). For S3 supply `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS` and `S3_SECRET`. Otherwise keep the file volume persistent. Optional spreadsheet variables are `GS_URL` and `GS_HMAC`.

Trust `DUVERYHODNA_PROXY` only for the exact immediate proxy IP if that proxy appends or replaces the rightmost forwarded address. Limit access to the listener. `LIMIT_IP` overrides the process-local per-minute limit. Use a shared edge limit across replicas.

- Monitor failed jobs, queue age, deferred work, emergency objects and disk usage. `GET /zdravi` checks liveness. A signed `GET /kontrola/{site}` checks a transactional test write/read/delete and returns version, oldest waiting age and nonce. Keep the server probe off the public proxy.
- Give each installation a private `ZALOHY` mount. Both backup and monitoring check the stored site marker under `<site>/<uuid>/YYYY-MM-DD/soubory/totoznost/<site>`. Keep legacy top-level day folders for recovery. They no longer count as current backups. Verify the first new snapshot and update off-host copy paths. Either version can restore the unchanged contents of a verified day folder. Mount the site UUID directory directly for the old monitor after rollback.
- With backup monitoring enabled (`HLIDAT_ZALOHY=1`), investigate incomplete or stale backups. Keep encrypted off-host copies of the database, objects, identity marker and configuration. Restore to isolated storage, compare counts and digests and reconcile later submissions before cutover. Never overwrite newer data to undo a code change.
- On identity mismatch stop changes. Verify the database site and UUID against `totoznost/{site}` in the matching file store. Restore the correct pair. Never fabricate a marker. Inspect deferred legacy D1 backup rows against R2 by ID and digest before authorizing recovery. Preserve originals and check whether mail already went out.
- For a local migration rehearsal, bundle `nastroje/cli.ts` with esbuild for Node ESM. Use `export` or `import` with `--web`, `--adresar` and `--archiv`. `porovnej` takes the first two options. `prehraj` additionally takes `--id` and `--ukol tym|potvrzeni|tabulka`. The local adapter uses `r2/` and a site SQLite file. Review dry runs first. `--zapis` permits changes. Replay may duplicate delivery.

For each local `r2/<key>`, save its R2 custom metadata as a JSON object at `meta/<key>.json` (including both extensions, e.g. `meta/podani/test/2026-12-16/TEST-1.json.json`). Preserve `email` as `ano`, `ne`, `ceka` or `limit`. Missing metadata is unknown. Check warnings before import, which retains the legacy fallback `ne`. Local `porovnej` returns 1 for missing metadata or a different imported email state. Native D1 submissions lack the import event, so a different fallback state is informational. In live R2/D1 comparisons, copies and imports share the same source tag, the D1 event records only the initial state, and reverse copies use a placeholder. Email discrepancies are informational (`info-email`). Content differences still fail. Re-import does not repair mail history or quotas. Reconcile them separately without replaying mail.

Maintenance retries a failed D1 step after 1 and 4 seconds. The administrator is alerted only when consecutive maintenance runs keep failing for about 20 minutes, at most once per site per day. `limity/<site>/d1-selhani` in R2 holds the time of the first failure and disappears after the first successful run. Logs contain only the error kind: `databaze-opakovani` for a retry and `databaze-selhala` for a failed run.

## Controlled updates

These tools require a separately initialized, versioned instance and a tested recovery path. Validate the real provider API, mailbox and service restart behavior on staging before enabling automation.

1. The release owner verifies CI, dependencies, tests and provenance. `npm run vydani -- --vydani 1.2.3 --zmeny "TEST-change"` builds one local JSON artifact in `dist/` after checks. It is blocked while workflow pins or owner handles are placeholders. The tool does not publish or verify a hosting platform's attestations. Independently verify the immutable release, origin and SHA-256 before approving.
2. On the approval workstation restrict `.aktualizace/` to the operator. `npm run klice` creates an encrypted Ed25519 private key and public PEM using a terminal passphrase. Distribute only the public key to verifiers and confirm its fingerprint separately. Back up the journals and approvals securely.
3. Prepare `.aktualizace/brany.json` from [the sample](../nastroje/brany.example.json). Use actual installed versions and unique targets. Order test, pilot, own sites, then external sites. `npm run nasad -- --vydani 1.2.3` previews offline. Check each URL, key set name, Cloudflare account, Worker and D1 ID alongside the digest, exceptions and recovery point. Add `--cislo` with a higher sequence and `--do` with a future UTC deadline covering the pilot day. Repeat with `--potvrdit` and the displayed digest to sign that plan.
4. Only an authorized operator runs `nasad` with the version, sequence and `--zapis`. Supply separate, scoped `PRISTUP_<key>` and `KONTROLA_<key>` for Cloudflare. Server handoff uses `PRISTUP_<key>` and `POTVRZENI_<key>` for a private HTTPS mailbox. Keep secrets off CI. The optional Compose profile `aktualizace` needs `BRANA_WEB`, `BRANA_VEREJNY`, `BRANA_SCHRANKA`, `BRANA_TOKEN`, `BRANA_POTVRZENI` and `KONTROLA`. Restrict mailbox access per site, prohibit redirects and caching. The updater verifies approvals and the launcher follows the active version.
5. On `ceka` resume the same run later. On failure stop the rollout, check the journal, active version, storage and queue. Verify the previous Worker version or server directory actually resumed. Preserve database changes compatible with the previous version. Never reset sequence counters. A security exception may shorten pilot waiting only with a newly signed plan.

At the end of the pilot day an oldest waiting age over one hour blocks rollout. In Compose, update the launcher and updater together. The updater waits up to six minutes for the launcher to report the target process on the shared `proces` volume before counting failed checks, including during rollback.

Allow the controller to read `schvaleni`. Use a single writer, immediately consistent reads and 404 only for missing objects. Retain approvals and results until completion. After expiry resume the original command. If the handoff was never confirmed and the mailbox has no approval or only a verified older one, the run stops with `nedoruceno`. Review the registry and use a higher sequence. A confirmed or observed handoff still requires a signed result. Never clear the journal.

### Cloudflare version checks

On 17 December 2026, a test instance on Cloudflare verified Worker uploads with inherited bindings, D1 migration, cutover, signed probes and rollback. A faulty version served HTTP 500 for 46 seconds under the previous procedure. Routing a probe to a version with 0% traffic using the override header was also verified. The automated retry and crash recovery logic was tested locally against a substitute API. Production data and D1 point-in-time recovery using this tool remain unverified.

The current Worker keeps 100% of ordinary traffic during the trial. The candidate gets 0%. Only signed trial requests carry `Cloudflare-Workers-Version-Overrides: <worker>="<candidate ID>"`. Until propagation completes the old version may respond. The tool requires three consecutive replies with the expected version before cutover, then repeats the check without the header. Each check allows 16 attempts three seconds apart. Three consecutive 5xx responses end the trial or trigger immediate rollback after cutover. A 429 breaks the 5xx streak and is retried, as are isolated 5xx responses and replies from the previous version.

A failed trial (`zkouska-workeru`) restores the previous version alone. After interruption, resume the same run to repeat the trial or remove the candidate if approval expired. Before rollback the tool also checks the 0% version against the recorded candidate. A foreign trial or another traffic split blocks the change. Avoid concurrent deployment edits. Check failures distinguish `kontrola-5xx`, `kontrola-429`, `kontrola-verze` (wrong version) and `kontrola` (other check failure) without recording URLs or response bodies.
