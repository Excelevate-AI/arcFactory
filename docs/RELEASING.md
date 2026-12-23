# Releasing arcFactory (maintainer checklist)

**Publishing is a maintainer action.** Nothing in this repository publishes to npm, creates a tag or makes a release public. The only automation is a manual workflow that prepares a **draft** release for you to review.

## Why `package.json` says `"private": true`

With `private` set, `npm publish` refuses, so an accidental publish (a wrong directory, a CI mistake, a copied command) fails instead of putting an alpha on the public registry. Flipping it is a deliberate edit in a reviewed commit, made only when the conditions below hold. `npm pack` still works with `private` set, which is how the draft workflow builds the tarball.

## Before the flip: what must be true

1. **ADR-005 conditions are met.** [ADR-005](ADR-005.md) (accepted 23 December 2026) supersedes ADR-004. It forbids a tag, npm publish, `private` flip or announcement until Gate 4 is met for a named runner profile and L4 (image tag not bound into the receipt) is fixed and independently re-checked. Making the repository public, publishing to npm and announcing it are each a public release in that sense.
2. **The status wording is still true** (below), and the README, `SECURITY.md` and the notes say it. If Gate 4 has since been met, that is an ADR-005 change, made first, not a side effect of a release.
3. **CI is green on Ubuntu and Windows** for the commit, and the suite has been run by you in all three modes: default, `GIT_DEFAULT_HASH=sha256`, and with a global `core.autocrlf = true` config (see [CONTRIBUTING](../CONTRIBUTING.md)). `npx tsc --noEmit` is clean and `node bin/arcfactory.mjs demo` ends `RESULT: PASS`.
4. **`CHANGELOG.md` is moved from Unreleased** to the new version with a date, and `package.json` carries that version in a reviewed commit (the workflow refuses a mismatch).
5. **The package contents are reviewed.** `npm pack --dry-run --json` lists only `bin/`, `src/`, `skills/`, `docs/`, `LICENSE`, `NOTICE`, `README.md`, `CHANGELOG.md` and `package.json`: no tests, scripts, `.github`, demo output, keys or environment files, and it includes `skills/arcfactory/SKILL.md` and `src/cli/main.ts`, which the CLI needs at run time.
6. **No secrets in the history or the tree** you are about to publish. Search for tokens, keys and personal paths yourself; do not rely on a redactor.
7. **You can name the support you offer.** `SECURITY.md` points at private vulnerability reporting for the repository; confirm that feature is switched on in the repository settings before you announce anything.

## Wording that must remain in the release notes

Whatever else the notes say, they must keep, unweakened:

- **Alpha.** Use on your own repositories only.
- **Gate 4 (the maker boundary) is not met.** N8 and N9 are open: a maker running with your operating-system permissions can read the approval key and push with its own git configuration. `boundary-check` is a measurement, not a boundary.
- **Not safe for client code or for unattended runs.**
- **No merge, deploy or production path exists.** `ready_for_owner_review` never means accepted, merged or deployed.
- **Gate 0 has not been run** on the real Claude Code and arcStack pair, and real Windows 11 has not been run, unless that has changed and the evidence is linked.
- No claim of speed, quality, token or cost savings.

The draft workflow writes all of these into the draft's notes; edit them only to add, never to remove.

## Making a draft

1. Merge the version change to the branch you release from.
2. In GitHub, **Actions**, **Release (draft only)**, **Run workflow**, and give the version exactly as in `package.json` (for example `0.1.0`, no leading `v`).
3. The workflow validates the version, typechecks, runs the tests, runs `npm pack`, checks the tarball for forbidden paths, writes `SHA256SUMS`, uploads both as workflow artifacts, and creates a **draft** GitHub release `v<version>` with both attached. Its `contents: write` permission exists only on the job that creates the draft. It cannot publish to npm and never makes the release public.
4. GitHub does not create the tag for a draft until a maintainer publishes it, and then points it at the commit the workflow recorded. Check this on the first use.

## Verifying the checksum

Download the tarball and `SHA256SUMS` from the draft (or the workflow artifact) into one directory:

```bash
sha256sum -c SHA256SUMS          # Linux; macOS: shasum -a 256 -c SHA256SUMS
```

```powershell
(Get-FileHash .\arcfactory-0.1.0.tgz -Algorithm SHA256).Hash.ToLower()   # compare with the line in SHA256SUMS
```

The checksum shows that the file you hold is the file the workflow built; it does not show that the workflow's source was trustworthy. Read the diff of the release commit and inspect the tarball (`tar -tzf arcfactory-<version>.tgz`) yourself before you publish.

## Publishing (yours, by hand)

Only after the checklist is true, and only by you:

1. Edit `"private": true` out of `package.json` in a reviewed commit (and nothing else in that commit), then repeat the pack review.
2. Publish the draft release in GitHub when you are satisfied, and, if you choose to use the npm registry, run `npm publish` yourself from a clean checkout of that commit with the account you control. Prefer a registry setup that requires your second factor.
3. If anything is wrong afterwards, deprecate or unpublish following the registry's rules, and say so in the changelog.

The repository does not automate any of step 1 or 2, and a test (`test/packaging`) fails if the draft workflow ever gains an `npm publish`, a public-release flag or a trigger other than a manual run.
