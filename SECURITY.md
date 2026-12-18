# Security policy

## Report privately

In this repository's **Security** tab, choose **Report a vulnerability**. Include the affected commit or release, runtime, configuration options, expected behavior, impact and a minimal reproduction with synthetic data. Omit keys, submission contents, real addresses and unredacted logs. If reporting is unavailable, ask for a private channel in a public issue without disclosing any details. For an incident in a specific installation, contact its operator privately.

We aim to acknowledge reports within **three business days** and provide a triage update within **seven business days**. These are response targets. Fix timing depends on impact and the available mitigation. Keep details private while we coordinate a patch, regression test and disclosure date with you. We will ask before crediting you publicly.

## Supported versions

During preview, fixes target the current default branch. No release is listed as supported yet. After the first stable release, only the latest stable version receives security fixes. Older versions, prereleases and forks have no backport commitment. Include exact revisions when reporting issues against them.

Review the [threat model](THREAT_MODEL.md) and [operating guide](docs/OPERATIONS.md) before testing. Work only on systems you control.
