# Lens: a static code index (advisory)

The lens is a small, dependency-free index of a repository: its files, their imports, their top-level symbols, and the calls that can be tied to exactly one definition. `arcfactory lens` answers four questions from it (where is this name, who uses this, what breaks if this changes, how do these two files connect) and can serve the same answers to an agent over a read-only MCP server.

**It is advisory.** It is a line-oriented scan with no type checker and no build. It is not a boundary, not a permission, not a scope, and not evidence for any gate. Nothing in the run engine decides anything from it. Every answer says so.

## What it is and is not

| It is | It is not |
|---|---|
| Our own scanner for TypeScript/JavaScript and Python | A compiler, a type resolver or a language server |
| A way to find a name, the importers of a file, and an import chain between two files | A proof that something is unused, safe to delete or safe to change |
| Deterministic: the same files give the same index bytes | A statement about runtime behaviour (dynamic imports, reflection, plugins, generated code) |
| Read-only against the repository: it never runs repository code | A security control. The scope of a slice and the guards are enforced elsewhere, unchanged |

No claim is made that using it saves tokens, time or cost, or improves what a model produces. Nothing here measures that.

## Coverage and honest limits

Indexed languages: TypeScript/JavaScript (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`) and Python (`.py`). Every other source language found (Go, Rust, Java, C, Ruby, and so on) is reported as an explicit `not indexed` line with its file count. It is never shown as an empty graph.

Every command prints its coverage: files indexed, languages not indexed, files skipped (with the reason: too large, binary, unreadable, symbolic link, skipped directory), imports that resolved, that were external, that could not be found, and that were ambiguous.

Limits that remain, all of them real:

- **Names, not types.** A call is linked only when exactly one definition matches through a local name, an import binding or a module qualifier. Method calls on values (`x.save()`) are never linked. A dynamic or computed call is not seen.
- **Ambiguity is returned, not resolved.** When a name, an import or a call could mean several things, the answer lists the candidates (exit code 2 on the CLI). Nothing picks one.
- **Imports.** Relative paths, the `.js` to `.ts` convention, directory indexes and Python modules found under the repository (relative dots, the repository root, `src/`, `lib/`) are resolved. Package names, `tsconfig` path aliases, `package.json` import maps, namespace packages across roots and `__init__` magic are not. An import literal inside `import("./x")` or `require("./x")` counts; a computed one is counted and not resolved. Re-export chains are followed to a depth of 12.
- **Line scanner.** The TypeScript scanner tokenizes (strings, template literals, comments, regex-like text) and tracks bracket depth, but it does not parse the full grammar. Unusual syntax can be missed, and a miss shows up as a missing edge, not as an error. The Python scanner works on logical lines with comments and string contents blanked.
- **Skipped on purpose.** `node_modules`, `.git`, `dist`, `build`, `vendor`, `.arcfactory`, `.arcfactory-state`, `target`, virtual environments and caches; minified or bundled files (`*.min.js`, `*.bundle.js`); binary files; files over 512 KiB (the cap is reported, with the count of files it excluded); symbolic links (counted, never followed). A walk is also bounded (50,000 entries, depth 40) and says so when it stops early.
- **Text handling.** A byte-order mark is stripped and CRLF is folded to LF before hashing and scanning, so a Windows checkout with autocrlf indexes to the same bytes as a Linux one. A file that cannot be read is counted, not fatal.
- **Staleness.** A saved index describes the files at the time of `lens build`. The query commands bring it up to date in memory before answering (only files whose content hash changed are re-read); they say when they did.

## Commands

```
arcfactory lens build [--full] [--json]
arcfactory lens find <name> [--json]
arcfactory lens users <file-or-symbol> [--limit N] [--json]
arcfactory lens blast <file> [--depth N] [--limit N] [--json]
arcfactory lens route <fileA> <fileB> [--json]
arcfactory lens mcp
```

Run them from inside the repository (any subdirectory). Paths are repository-relative with forward slashes; a Windows-style path with backslashes is accepted and normalised. `--json` prints one document with `"schemaVersion": 1`, an `advisory` string, the `coverage` and the answer.

- `build` indexes the files and saves the index. It is the only command that writes anything (see below). Only files whose content hash changed are re-scanned; `--full` re-scans every file. The saved bytes are identical either way (tested for edits, additions, deletions and renames).
- `find <name>` lists files and top-level symbols whose name or path matches exactly. Several matches are all listed.
- `users <target>` lists importers of a file, or the imports and calls of a symbol. The target may be a file path, `path#symbol` or a bare symbol name; a bare name with several definitions returns candidates.
- `blast <file>` lists the files that import a file directly or through others, grouped by depth, with counts. Output is capped; the answer says how many were not listed and whether the depth limit hid more.
- `route <fileA> <fileB>` finds the shortest chain of imports from one file to the other, or says `no static route found` together with the coverage that limits what that means.
- `mcp` serves the same answers over stdio (below).

Exit codes follow the rest of the CLI: 0 answered (including "no match"), 2 ambiguous (candidates listed), 1 unknown file or symbol, refused path or error, 3 usage mistake. An error ends in the same five-line shape as other commands.

## Where the index is saved

`lens build` writes `<state dir>/lens/index.json`, in the project's private state directory (`projectStateDir`, outside the repository), the same place as other derived state such as run logs. When the directory has no valid `.arcfactory/project.json`, the project id `lens` is used. This means `lens build` leaves the working tree clean (tested with `git status`), cannot be committed by mistake, and cannot collide with a file the repository owns. The file is written atomically (temporary file, then rename) and refuses a symbolic-link target. It carries a schema, the scanner version, the limits it was built with and a SHA-256 of its canonical content. A saved index with a different scanner version or limits, or whose hash does not match, is ignored and rebuilt in memory; it is never trusted.

The content hash covers no timestamp, path of the machine or randomness.

## The MCP server and its no-write guarantee

`arcfactory lens mcp` is a stdio server speaking JSON-RPC 2.0, one message per line. It answers `initialize`, `notifications/initialized`, `ping`, `tools/list` and `tools/call`. Batches and any other method are refused with the standard JSON-RPC errors. Protocol versions 2025-06-18, 2025-03-26 and 2024-11-05 are accepted.

The tools are exactly these five, each annotated read-only:

| Tool | Answers |
|---|---|
| `lens_find` | files and top-level symbols by exact name or path |
| `lens_users` | importers of a file, or imports and calls of a symbol |
| `lens_blast` | transitive importers of a file, by depth |
| `lens_route` | the shortest import chain between two files |
| `lens_coverage` | what the index covers and its limits |

There is no tool that builds, saves, writes, runs or approves anything.

**What the guarantee is.** The server is made of lens modules that have no path to project state:

- It does not import the event log, the run store, the approval key code, the controller, the workspace code, the checks runner or the persistence module that writes the index. It imports only other lens modules and a few Node built-ins.
- The only filesystem calls in the whole lens read path are `lstatSync`, `readdirSync` and `readFileSync` (reading source files and the saved index). There is no `writeFile`, `appendFile`, `rename`, `unlink`, `mkdir` or `open` for writing.
- It never starts a process (no `child_process`, no `spawn`/`exec`) and never evaluates code (`eval`, `Function`, dynamic `import()` of repository content).
- Path arguments are confined to the repository root: control characters, `..` that escapes, absolute paths outside the root, drive letters, UNC paths, alternate-data-stream colons and over-long paths are refused. Paths are looked up in the index; they are never opened.

`test/lens/mcp-structure.test.ts` checks this structurally: it builds the import graph of the server's modules, asserts it is exactly the expected set of lens modules, asserts which `node:fs` functions are imported, asserts that forbidden calls and tokens are absent, runs negative controls (the checker must flag the persistence module and the CLI command module when given them), and asserts the exact five tool names. `test/lens/mcp.test.ts` runs the protocol, including a real spawned `bin/arcfactory.mjs lens mcp`.

**What the guarantee is not.** It is a property of this code and of an import-graph and token check, not an operating-system sandbox. A process running as the same user can still read what that user can read, as it always could; this server just does not offer it. It does not make an agent that uses the server safe, and it does not change the Gate 4 position.

## How the slice pack uses it

The slice pack has an optional `neighbourhood` section (see `docs/PACK.md`). When a saved lens index exists for the project, the pack gatherer fills it from the slice's declared scope paths: for each indexed file inside the scope, what it imports from outside the scope and which outside files import it, ranked by how many outside importers a file has, capped (12 files, with per-line caps), in a fixed order, with `expand:` commands that point at `lens users` and `lens blast`. It is labelled advisory and carries the index's short hash.

- It is optional and ranked: under a short budget it is shrunk and dropped like any other optional section, and the binding sections are untouched.
- It is never binding. It does not widen, narrow or restate the slice's allowed paths.
- With no saved index, nothing changes: the pack is byte-identical to the one built before the lens existed, and `arcfactory pack S1 --section neighbourhood` says `not in this pack: lens not built`. A saved index that is damaged, or a scope with no indexed file, is ignored the same way and the section request says why.
- The pack never writes an index. Only `lens build` does. The saved index is brought up to date in memory so an edit made after the build still shows.

## How survey uses it

`arcfactory survey` builds the index in memory (it writes nothing, as before) and, for each suggested guard path that many files outside it import (five or more), adds a labelled blast-radius hint with the counts and what the scan could not see. It changes no guard suggestion and no `enroll` output; it is a hint for the person reading the survey. If no guard path has that many importers, the survey text is unchanged. `--json` adds `guards.blastHints` and a `lens` coverage summary.

## Advisory, not a boundary, not evidence for any gate

The lens can be wrong in both directions: it can miss an importer (dynamic or aliased imports, languages not indexed) and it can list a candidate that is not the one meant. Do not use it to decide that a change is safe, that a file is unused, or that a slice stayed in scope. Scope is enforced by the workspace and policy code, guards by the guard checks, and gates by the evidence they already require. None of them reads the lens.
