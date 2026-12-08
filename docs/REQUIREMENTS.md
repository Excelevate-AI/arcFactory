# The requirements ledger (optional)

An opt-in record of what the software must do, with stable ids, a statement of which slice covers which requirement, a coverage check, and a signed owner approval that is bound to the file's exact content. A project that does not opt in behaves exactly as it did before: no new file, no new check, no new line in status, doctor, the floor or the proof packet, and an unchanged plan digest.

## What it proves, and what it does not

It proves four things, and only these:

1. The owner approved this exact requirement text. The approval is a signed `requirements.approved` record in the private run log, bound to a digest of the validated content. Any edit to an id, kind, text or note makes the approval stale. Whitespace, key order, list order, CRLF line endings and a byte-order mark do not change the digest.
2. Every requirement in the file is declared (`covers`) by at least one slice, and nothing declares an id that is not in the file.
3. Every requirement is covered by a slice that has at least one required check, so something would observe it.
4. At the moment a maker is admitted, all of the above held for the current files.

It does **not** prove that a check tests the requirement. `covers` is a declaration in the plan, not a verified link between a statement and an assertion. A required check that has nothing to do with `FR-3` still satisfies "proved" for `FR-3` if the slice covering it names that check. Reading the checks against the requirements is the owner's review, and the approval records that the owner read them, not that they are right. The signature proves the holder of the approval key signed it, not who was at the keyboard; a same-user process that can read the key can sign (N9, N10 in `docs/TRACEABILITY.md`), and the ledger does not change that. Gate 4 (boundary) is unchanged and not met.

## Opting in

Two additions to `docs/arcfactory/map.json`, both optional:

```json
{
  "requirements": { "file": "docs/arcfactory/requirements.json" },
  "slices": [{ "id": "S1", "covers": ["FR-1", "AC-1"], "...": "..." }]
}
```

`requirements.file` is a repository-relative path with forward slashes, ending in `.json`, at most 200 characters, never `map.json` itself, with no `.`, `..` or empty segment. `covers` is only accepted when the map opts in. Both are part of the plan digest, so adding, changing or removing the opt-in is a plan revision and voids the plan approval (the reverse is also true: removing the opt-in does not leave a stale ledger gating anything). A map without these keys validates and digests byte-for-byte as before; `test/requirements/map.test.ts` pins a digest.

## The file

```json
{
  "schemaVersion": 1,
  "projectId": "my-project",
  "requirements": [
    { "id": "FR-1", "kind": "functional", "text": "A permitted user receives the excerpt." },
    { "id": "NFR-1", "kind": "quality", "text": "The excerpt arrives in under two seconds on the test fixture.", "note": "optional" },
    { "id": "AC-1", "kind": "acceptance", "text": "A user from another team receives no excerpt." }
  ]
}
```

| Rule | Value |
|---|---|
| Id | `^[A-Z][A-Z0-9]{0,7}-[0-9]{1,6}$` (`FR-1`, `NFR-12`, `AC-103`), unique |
| `kind` | `functional`, `quality` or `acceptance` |
| `text` | one statement, 1 to 600 characters, no control, bidirectional or invisible characters |
| `note` | optional, same limits |
| Size | at most 500 requirements and 256 KiB; the file is read with a size cap, never through a symlink or junction that leaves the repository |
| Keys | unknown keys are rejected at every level; `projectId` must equal the map's project |

## Commands

```
arcfactory requirements init [--write]
arcfactory requirements check [--json]
arcfactory requirements show
arcfactory requirements approve --as "<Name>" [--yes-risk]
```

- `init` prints a skeleton with two placeholder requirements. It writes nothing unless `--write`, and it never overwrites a file (or follows a link). The placeholders fail `check` until you replace them, so a skeleton cannot be approved by accident.
- `check` is read-only. Exit `0` clean, `2` problems, `1` an error (no map, unreadable file). The problem classes: `file_missing`, `file_unreadable`, `file_invalid` (with every validator error), `wrong_project`, `placeholder`, `uncovered` (no slice covers it), `unknown` (a slice covers an id that is not in the file), `unproved` (covered only by slices with no required check). Each problem prints its own repair. When the file exists at the default path but the map does not opt in, `check` says so as information and exits `0`. `--json` prints the same report as data.
- `show` prints the coverage matrix (requirement, covering slices, proving checks) and the approval state, and repeats the limit above.
- `approve` is `plan approve` for the ledger: the approver must be the owner of a slice, the check must pass, it shows the count by kind, the short digest and the coverage, and it needs a typed `yes` on a terminal or `--yes-risk`. It uses the approval key `arcfactory init` recorded, with the same key-trust rules as plan approval, and prints the key line. The signed record covers `{format, projectId, approver, approvalId, at, requirementsDigest}`. It is bound to the project and the content, **not** to a plan revision, so re-planning slices does not force a re-approval of text that did not change.
- `plan validate` also runs the check when the map opts in, and fails with the number of problems.

## Where it is enforced

When the map opts in, a maker starts only if the requirements are approved for their current content, in guided and autonomous mode, in addition to (not instead of) the plan approval and the boundary requirement.

1. `arcfactory run` and `arcfactory resume` refuse before the confirmation prompt: exit 1, `work changed: no`, no workspace, no maker, no event.
2. The controller refuses again (`stopReason: requirements_not_approved`) if a programmatic caller reaches it. The CLI passes evidence only; the controller decides from the map whether the ledger is required, and a caller that omits the evidence is treated as having none (fail closed). It also re-runs the coverage check against the approved content, so a plan revision that stopped covering or proving a requirement is refused even though a signed approval of the text exists.

The refusal states the state and the repair. Real output after the file was edited following its approval:

```
error: requirements not approved, so no maker was started (stale): docs/arcfactory/requirements.json changed since it was approved (its digest e1f536bfa15e no longer matches the signed approval requirements-approval-6508a787-e1f4-48e6-8cd0-1d6113101130 of 122012b387e1).
stage: run
work changed: no
candidate: none
next: Review what changed in docs/arcfactory/requirements.json, then run "arcfactory requirements approve --as "<Name>"" again; the earlier approval no longer applies.
```

The other states are `not_approved` (`... (not_approved): <file> (digest <12 hex>) has no signed approval.`), `stale` is shown above; `forged` (a record did not verify under the project's recorded key, or the key is not recorded), `unreadable` (missing, unreadable or invalid file), `problems` (the check fails), and `not_supplied` (a programmatic caller gave the controller no evidence).

## Where it is reported

- `arcfactory status` and `status --json`: a `Requirements:` line (counts, approver, short digest, event number, key line) and `covers` on the current and next slice. A map that does not opt in prints and emits nothing new.
- The proof packet: a "Requirements covered" section after "Boundary" listing the requirements the slice declares with their approved text, the approver, the short digest and the `requirements.approved` event number (also in the JSON block and the sources table). The block is part of the readiness digest, so editing a staged packet to claim an approval is refused at export. When the map opts in but no approved ledger reached the packet, it says NOT APPROVED and quotes no requirement text. The packet does not change what is READY.
- The factory floor: a "Requirements" item in the honest banner (approved, stale, not approved, problems, not checked, or not used, each with its event citation or the reason there is none) and a chip per covered id on each slice card. `docs/FLOOR.md` describes the page; this adds no control to it.
- `arcfactory doctor`: a read-only `requirements` item when the map opts in, `ok` when approved for the current content and `warn` with the repair otherwise. It never blocks and never stops a maker from being admitted.

## Limits

- The ledger checks that statements are declared, covered, and approved. It cannot check that a statement is true, complete or testable, and it cannot check that a check tests it.
- Placeholders are detected by the marker `[REPLACE THIS]`. A requirement the owner rewrites into something vacuous passes.
- Approval authority is the same as plan approval: a named person at a terminal, signed with a key a same-user process can read (N9, N10). The ledger inherits those limits and closes none of them.
- One requirements file per project. There are no sub-requirements, priorities or versions; a requirement is replaced by editing it and approving again.
