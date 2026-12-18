# Threat model

## Assets and boundaries

Protect submission text, attachments, contact details, queue state, backups, configuration, credentials and update integrity. The browser and all request fields are untrusted. A site operator controls the HTTPS endpoint, database, file store, mail account, optional integrations and backups. Isolate these per site. Anyone with administrative access to the host or provider may be able to read data.

| Threat | Controls | Residual risk |
| --- | --- | --- |
| Automated or cross-site submissions | HTTPS origin allowlist, body and field limits, quotas, optional Worker Turnstile, server IP limit | Outside a browser, Origin can be forged. Missing or failed verification can still lead to storage and team mail. The hidden field is a signal only. |
| Duplicate requests and outages | Submission ID and content digest, transactional database jobs, limited emergency copies | A 200 can reflect emergency storage. Attachments may be missing. A crash after sending can cause duplicate mail. Quotas, exhausted retries and simultaneous failures require operator action. |
| Malicious files or markup | File size, type and signature checks, normalized filenames, HTML escaping | A matching file signature does not establish safety. Keep objects private and inspect files separately. Field type labels do not enforce business rules. |
| Data crossing sites | Per-site bindings, database and file identity checks, scoped credentials | Bad routing, a compromised administrator, misdirected mail or restored backups can still disclose data. |
| Malicious contributions or updates | Independent reviews, restricted CI, locked dependencies, signed approval with digest, expiry and sequence, local journals | A digest alone does not establish provenance. Losing a journal weakens replay protection. A compromised signer, runner or dependency can undermine these controls. The project has a single maintainer for now, so independent review is not yet available. |

## Data leaving the service

The optional browser client can retain drafts in session storage. Other scripts on that origin may read them. Turnstile involves a third party. Team mail can contain submission text and attachments. Confirmation mail uses the supplied address. An enabled spreadsheet integration exports data to a separate endpoint. The team address may be shown in errors. The source page path can contain personal data even after query strings and fragments are removed.

Keep logs, mailboxes, spreadsheet access, backups and object lifecycles under separate retention and access policies. Operators supply TLS, abuse monitoring, storage encryption, recovery drills and credential rotation. The gateway offers no end-to-end encryption, guaranteed delivery, distributed denial-of-service protection or automatic erasure from external systems. See [Operations](docs/OPERATIONS.md) and [Security](SECURITY.md).
