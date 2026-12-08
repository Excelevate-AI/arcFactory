# Security policy

## Reporting a vulnerability

**Please report privately. Do not open a public issue, pull request or discussion for a vulnerability.**

Use GitHub's private vulnerability reporting for this repository: on the repository page choose **Security**, then **Report a vulnerability**
(direct link: <https://github.com/Excelevate-AI/arcFactory/security/advisories/new>). That opens a private security advisory visible only to you and the maintainers. If that option is not available to you, open a public issue that says only that you have a security report and asks for a private channel, with **no details**.

Please include what you ran, on which platform and Node and Git versions, what you expected and what happened, and the smallest way to reproduce it. Do not include real secrets or another person's data; a fictional repository is enough.

This is a small, volunteer-run alpha: there is no service-level promise, but reports are read, acknowledged when seen, and handled in good faith. Please allow time to fix before discussing it publicly.

## Supported versions

Only the **latest alpha**, the current `main` branch and the version in `package.json`. There are no maintained older lines.

## What counts as a vulnerability

arcFactory's promise is narrow: a controller that carries work to an exact, checked candidate and records proof. These are in scope, and are what we most want to hear about:

- A way to make `ready_for_owner_review` appear without every required check passing on the exact current candidate, or without an independent checker result.
- A way to get an approval accepted that was not signed with the project's key, or that is replayed across an action, target, scope, candidate, run or expiry, or a stale approval honoured.
- Any control or path that lets a UI, a network request, the lens MCP server, a snag or a document approve, run, merge, deploy or push, or alter the run log or approval key. (The factory floor and the lens are meant to be read-only.)
- Secrets, tokens or home-directory paths reaching a proof packet, a snag export, a status line or the factory-floor page despite the redactors; control characters or markup from untrusted text reaching a terminal or the HTML page unescaped.
- Writes outside the places documented for a command (for example a read-only command creating files, a symbolic link being followed out of a repository, a path escaping its root).
- The live factory-floor server accepting a request without its token, from another Host or Origin, or with a method other than `GET`.
- Commands from a repository being executed by a command documented as read-only (`survey`, `lens`, `status` and the like).

## Known, documented limits (not vulnerabilities)

These are accepted and recorded; reporting them again helps no one, but a clearer way to demonstrate one, or a mitigation, is welcome as an ordinary issue.

- **N8 and N9 are open by design.** A maker that runs with the owner's own operating-system privileges can read the approval-signing key (N9) and can push using its own git configuration (N8); with the key it could also forge a key record (N10 is detected, not closed). `arcfactory boundary-check` is a measurement of one runner configuration, not a boundary. They are recorded in [ADR-004](docs/ADR-004.md), described under "Known limits of this layer" in [docs/DESIGN.md](docs/DESIGN.md), kept as visible `todo` tests, and planned in [docs/GATE4-PLAN.md](docs/GATE4-PLAN.md). **Gate 4 is not met.**
- arcFactory is **not a sandbox**. A compromised local machine, or a process running as you, is outside what it promises.
- A signature proves that the holder of the key signed, not who was at the keyboard; `--as <name>` is an assertion.
- The run log and the staged proof packet are one trust domain, and a tail truncation of the log is not detected.
- The lens is an advisory, line-based index and can miss importers. The redactors for packets and snags are best effort.
- Use is limited by ADR-004 to your own repositories. Reports that depend on running a maker with client code or unattended on a shared machine describe a use that is outside the stated conditions.

If you are unsure whether something is in scope, report it privately anyway.
