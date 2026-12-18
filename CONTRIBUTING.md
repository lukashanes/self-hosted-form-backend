# Contributing

Use [private reporting](SECURITY.md) for security issues. For other changes, describe the problem and expected behavior in an issue or pull request. Discuss storage changes, new dependencies and public protocol changes first. Follow the [code of conduct](CODE_OF_CONDUCT.md).

## Local checks

Use Node.js 24 and the committed npm lockfile. Start with `npm ci`, write a failing regression test, then run `npm test` and `npm run typecheck`. Keep tests local and use synthetic `TEST-…` and `example.com` data. Never include a real configuration, key, database dump or submission.

- `tests/databaze.ts` runs shared storage cases. Set `TEST_PG_URL` only for a disposable database on loopback with permission to create and drop test schemas. Without it, PostgreSQL tests skip.
- For client changes run `npx playwright install chromium webkit` and `npm run test:client`. Report browser skips explicitly. For attachment changes, check actual file transfer separately in an isolated environment.
- Review lockfile changes and run `npm run audit` when registry access is available. Explain each new dependency. Keep the Worker free of Node-only imports.
- Preserve receipt and retry behavior. Test database changes with the previous reader, document recovery and avoid destructive migrations.

## Language

Code, identifiers and comments follow the existing Czech conventions. Use concise Czech comments for decisions that need explanation. Existing external API names stay as they are. Issues and review discussions are welcome in English or Czech. Write public documentation in English and keep both READMEs in sync.

| Czech identifier | English |
| --- | --- |
| `jadro`, `vstup` | core, input |
| `web`, `formular`, `pole` | site, form, fields |
| `podani`, `potvrzenka` | submission, receipt |
| `prilohy`, `uloziste` | attachments, storage |
| `ukol`, `odlozeno` | job, deferred |
| `zaloha`, `obnova` | backup, recovery |
| `otisk`, `schvaleni` | digest, approval |
| `vydani`, `nasad` | release, deploy |

Keep the diff focused. Include test evidence, known gaps, documentation and an unreleased changelog entry. [Governance](GOVERNANCE.md) explains who reviews and merges. By submitting a contribution you agree to license it under the [Apache License 2.0](LICENSE).
