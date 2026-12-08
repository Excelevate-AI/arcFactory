## What and why

<!-- One concern per pull request. Link the issue. -->

## Checklist

- [ ] `npx tsc --noEmit` is clean
- [ ] `npm test` passes in all three modes: default, `GIT_DEFAULT_HASH=sha256`, and with a global git config that sets `core.autocrlf = true` (`GIT_CONFIG_GLOBAL=...`)
- [ ] `node bin/arcfactory.mjs demo` still ends `RESULT: PASS` with every assertion held
- [ ] New behaviour has tests that failed before the change; a command documented as read-only has a test that it writes nothing
- [ ] `docs/TRACEABILITY.md` and `CHANGELOG.md` are updated, and any other doc the change touches
- [ ] No runtime dependency added, TypeScript stays erasable, imports use explicit `.ts` extensions
- [ ] Works on Windows and POSIX (paths via `node:path`, CRLF tolerated, no shell strings); a skipped test says why
- [ ] No claim of Gate 4, safety, speed, quality or cost savings; `ready_for_owner_review` is never described as accepted, merged or deployed
- [ ] Nothing here lets a UI, a network path or a tool approve, run, merge, deploy or push
- [ ] No secrets, tokens, `.env` files, private repository content or real personal data in code, tests, fixtures or this description
- [ ] The work is my own or I may license it under Apache-2.0; no text, code or figures copied from another project

## How I checked

<!-- What you ran and what you saw. Say what you could not check. -->
