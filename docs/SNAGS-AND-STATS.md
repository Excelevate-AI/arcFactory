# Snags and stats

Two small, local, read-mostly features that let the owner see where arcFactory is rough and what their own run log holds. Neither calls a model, neither touches the network, and neither is evidence for any gate. Gate 4 is unchanged.

## Snags: `arcfactory snag`

A **snag** is friction: a command or an instruction that did not behave as documented.

```text
arcfactory snag "<text>" [--command <name>] [--json]
arcfactory snag list [--json | --text]
```

- **Where it goes.** One append-only file, `snags.jsonl`, in the arcFactory data directory (`%LOCALAPPDATA%\arcfactory` on Windows; `$XDG_STATE_HOME/arcfactory` or `~/.local/state/arcfactory` elsewhere), next to `projects/` and outside every repository. It is **not** the run log and **not** the signed approval ledger. It is per user, not per project, so a snag can be recorded before a project is enrolled (when `survey` or `init` is what misbehaved). `arcfactory clean` does not touch it, and arcFactory never deletes it.
- **What a record holds.** The redacted text, an optional `--command` tag, a timestamp, the arcFactory version, the Node version and the platform, and how many items were masked. Nothing about the repository, the project id or the run.
- **Bounds.** The text must be 1 to 1000 characters (counted before redaction); empty, whitespace-only, over-long and NUL-containing input is a usage error (exit 3) and nothing is written. Line breaks and tabs become a space. The file stops growing at 1 MiB; the command then says how to proceed and leaves the file alone. A symbolic link in the file's place is refused.
- **No path to run state.** The snag code imports nothing from the run log, the approval key, the signer or the writer lock; a test checks that structurally. A snag cannot alter a run, a label, a check or an approval, and nothing reads a snag back except `snag list`.
- **Sharing.** `arcfactory snag list --text` prints plain text for pasting into an issue. The reminder to review it first goes to stderr, so the pasted text stays clean. Nothing is sent by arcFactory, ever.

### The redactor, and its limits

The redactor is the packet redactor (secret shapes such as GitHub, Slack, AWS, Google and `sk-` keys, JWTs, private-key blocks, URL credentials, `Authorization` and cookie headers, and `password=`, `token:` style assignments) plus, for snags: email addresses, credential flags such as `--token <value>`, home directories (`C:\Users\<name>`, `/home/<name>`, `/Users/<name>`, `/root`, the WSL form `/mnt/c/Users/<name>`, and the home directory in `HOME` and `USERPROFILE`, replaced by `~`, user name included), and opaque tokens of 32 or more URL-safe characters that mix upper case, lower case and digits. Records are redacted again when listed, because the file is plain text that any process running as you could append to.

It is **best effort**. It masks what it recognises and cannot know what is private to you. It does **not** mask: a bare name in prose, an IP address, a hostname, a company or repository name, a short or all-lower-case hex secret, a password that is quoted in prose without a key, or a secret with no recognisable shape. A key word followed by `:` or `=` can also mask an innocent value. Read what you share. Tests pin both what is masked and these known gaps.

## Stats: `arcfactory stats`

```text
arcfactory stats [--json] [--project <path>] [--since <date>]
```

A report of counts taken from **this project's own run log and nothing else**: no transcripts, no model output, no clock but the log's. It appends nothing, repairs nothing and creates no directory.

| It reports | Taken from |
|---|---|
| The window, and the number of runs (finished, and started without a recorded finish) | `run.started`, `run.finished` |
| Slices seen, and slices that reached `ready_for_owner_review` (the **last** label recorded for the slice in the window) | `slice.label` |
| Repair rounds in total, per slice, and on slices that reached ready | `repair.requested` |
| Checker results by verdict, results rejected as not independent or not intact, findings by severity | `checker.result` |
| Check receipts by state | `check.receipt` |
| Stop reasons, one per finished run | `run.finished` |
| Interventions as the log records them: approvals granted and refused, resumes, items that waited for a person, plan and requirements approvals | `approval.*`, `note` (`run.resumed`), `decision.queued`, `plan.approved`, `requirements.approved` |
| Slice-pack sizes per role, if the log has any | `pack.built` |

### Rules it keeps

- **Counts only until there is a sample.** With fewer than 5 slices that reached ready it prints counts and no average or rate, and says so in one line. At 5 or more it adds repair rounds and interventions per ready slice and the mean pack size, and names the denominator: only slices that got there.
- **No comparison.** Every report ends by saying that these are counts, not a comparison, and that a before and after measurement under the same conditions is needed before anything can be called an improvement. The report never uses a word that claims one, and a test checks that for every sample size.
- **Only what the log records.** This version writes no hold event, so holds are shown as "not recorded", not as zero. Approvals are counted as the log records them; signatures are not re-verified here (`arcfactory status` does that). A ready label is counted as written, not re-checked against the candidate.
- **Tolerant of a damaged or foreign log.** A line that is not an event is counted and skipped, an unfinished final write is ignored, and events of a type this version does not know are counted apart and used nowhere. Log text never reaches the report: a value outside the known vocabulary is grouped as "unrecognised".
- **`--since <date>`** keeps events at or after a date (`YYYY-MM-DD` is read as UTC midnight, or give an ISO timestamp). **`--project <path>`** reports on another repository from anywhere.

### What stats does not tell you

A small project produces small numbers, and slices that never reached ready are not in any average. Repair rounds and interventions depend on how hard the slices were and how the owner works. These counts describe one log; they do not say whether arcFactory helped, and nothing here claims a saving of time, tokens or money.
