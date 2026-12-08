# Claude Code CLI facts the Gate 0 adapter relies on

Source: `claude --version` and `claude --help` run on 2026-12-07 on Linux x64 (Node v22.23.5). No prompt was sent and no model was called.

Version string, exactly as printed:

```
2.1.337 (Claude Code)
```

The full `claude --help` text of that version is kept verbatim in `test/fixtures/fake-claude/help.txt`. The simulated `claude` used by the tests prints it.

CONFIRMED means the flag is listed in that help text. UNCONFIRMED means the help text does not state it, so only a live run can show it. `arcfactory gate0` re-reads `claude --help` on the machine it runs on and reports each flag below as CONFIRMED or MISSING.

## Flags the adapter passes

| Flag | Status | Help text relied on |
|---|---|---|
| `-p`, `--print` | CONFIRMED | `Print response and exit (useful for pipes).` |
| `--output-format <format>` | CONFIRMED | `Output format (only works with --print): "text" (default), "json" (single result), or "stream-json" (realtime streaming)` |
| `--json-schema <schema>` | CONFIRMED | `JSON Schema for structured output validation (only works with --print).` The example is an inline JSON string. |
| `--allowedTools`, `--allowed-tools <tools...>` | CONFIRMED | `Comma or space-separated list of tool names to allow (e.g. "Bash(git *) Edit")` |
| `--tools <tools...>` | CONFIRMED | `Built-in tools to make available: "" for none, "default" for the default set, or tool names (e.g. "Bash,Edit,Read")` |
| `--permission-mode <mode>` | CONFIRMED | `(choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")`. The adapter never passes `bypassPermissions`. |
| `--permission-prompts <target>` | CONFIRMED | `Who answers permission prompts with --print: "host" ... or "none" (nobody: anything that would prompt is denied automatically; the permission mode still decides everything else)` |
| `--session-id <uuid>` | CONFIRMED | `Use a specific session ID for the conversation (must be a valid UUID)` |
| `--no-session-persistence` | CONFIRMED | `Don't save sessions to disk; they can't be resumed (only works with --print)` |
| `--plugin-dir <path>` | CONFIRMED | `Load a plugin from a directory or .zip for this session only` (passed only when the owner supplies a directory) |
| `--max-budget-usd <amount>` | CONFIRMED | `Maximum dollar amount to spend on API calls (only works with --print)` (passed only when set) |
| `--restricted` | CONFIRMED | `confines the file tools to the working directories (--add-dir included)`; also `removes the built-in tools that run commands or code (Bash, PowerShell ...) ... unless --tools names them` and `ignores user, project and local settings files`. Passed only when the owner sets it. |
| `--max-turns <n>` | UNCONFIRMED | Not listed in `claude --help` 2.1.337. Passed only when the owner sets `maxTurns`; `arcfactory gate0` blocks if it is set and the help does not list it. |

## Flags that exist and are deliberately not passed

| Flag | Status | Reason |
|---|---|---|
| `--add-dir <directories...>` | CONFIRMED | `More directories Claude can access`. It widens access, so it is never added: path scoping relies on the working directory, `--tools`, `--allowedTools` and the permission mode. |
| `-c`, `--continue`, `-r`, `--resume`, `--fork-session`, `--from-pr`, `--teleport` | CONFIRMED | Would share or continue a session. Refused in `extraArgs`. |
| `--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions` | CONFIRMED | Lift the permission ceiling. Refused in `extraArgs`. |
| `--bare` | CONFIRMED | `skip hooks (those defined in settings and by installed plugins ...)`. Not used. |

## Behaviour the help text does not state (UNCONFIRMED)

- The prompt is read from stdin when `-p` is given and no prompt argument is passed. The help says only `useful for pipes`. The adapter sends the prompt on stdin because a Windows `.cmd` shim cannot carry quotes or newlines in an argument.
- The shape of the `--output-format json` object: the adapter reads `type`, `is_error`, `result` (a string), `structured_output` (an object) and `session_id` if present. None of these field names appears in `--help`.
- Where `--json-schema` output appears in that object.
- That `--json-schema` accepts a file path. The help gives only an inline JSON string. Through a Windows `claude.cmd` shim an inline string cannot be passed (it contains `"`), so the adapter drops `--json-schema` there and records `jsonSchemaOmitted` in the evidence. The schema is still in the prompt and `invokeRole` still validates the result.
- What `--permission-mode dontAsk` denies in practice.
- A per-path restriction for Edit or Write. The `--allowedTools` example shows `Bash(git *)`; path specifiers for file tools are not stated, so none is generated.
- That `--session-id` and `--no-session-persistence` can be combined.
- That a slash command such as `/arcstack` runs under `-p`.
- The text format of `claude plugin list`. `claude plugin list --help` shows `--json  Output as JSON`; the shape of that JSON is not stated either. The doctor probe that reads the installed arcStack version parses text lines and is a guess until a live run confirms it.
