# Project governance

Contributors propose changes. Reviewers assess correctness, safety and test evidence. Maintainers triage reports, review changes and look after assigned areas. The project owner grants and revokes privileges. The [code owner list](.github/CODEOWNERS) names the current reviewers.

| Authority | Holder | Scope |
| --- | --- | --- |
| Merge | Explicitly authorized maintainers | Merge reviewed pull requests after required checks |
| Release | Project owner only | Approve a specific commit, version, artifact digest and provenance for publication |
| Deploy | Each installation's operator | Approve the exact artifact and target list for that installation |

No grant implies another. For project-operated installations only the project owner approves deployment. External operators control their own credentials and schedules. A release never authorizes an update by itself.

The project currently has one maintainer, [@lukashanes](https://github.com/lukashanes), who is also the owner. Until a second maintainer joins:

- Every change goes through a pull request with passing checks. Nobody pushes to `main` directly.
- Sensitive changes (intake, anti-spam, storage, release tooling, CI and ownership rules) need a regression test and a written risk note. They stay open for at least two days, except urgent security fixes.
- Automated assistants may write and review code. They never approve, merge or release.

Once there are two independent maintainers, sensitive changes require approval from a maintainer who did not write them, on the current revision. With three or more, they require two such approvals. Resolve disagreements by documenting evidence. The owner settles scope disputes without waiving safety checks.

## Becoming a maintainer

A contributor or reviewer can nominate a candidate with examples of sustained contributions, constructive reviews, incident handling and familiarity with an area. The owner checks conflicts of interest, account security and recovery readiness privately, seeks feedback from other reviewers when there are any and records the scope and review date. Start with triage or review. Grant merge access separately after supervised reviews. Revisit access quarterly.

## Leaving or suspension

A maintainer may resign privately. The owner may suspend access immediately for suspected compromise, unsafe actions or misconduct. Inactivity or a change of responsibilities prompts a scope review and a chance to respond. Remove stale permissions and ownership entries, transfer open work and rotate exposed credentials. Document the decision without publishing private details. Affected contributors can request reconsideration by an uninvolved reviewer. Restoring access requires a fresh security check and explicit grant.
