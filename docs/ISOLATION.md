# Isolation: the reference Linux container profile

**Status, stated first.** This is the Linux half of Gate 4 work package WP6 ([GATE4-PLAN.md](GATE4-PLAN.md)): a generator for a hardened Docker runner configuration, and a measurement of it with `arcfactory boundary-check`, made on one machine on 9 December 2026. **A passing receipt is a measurement of this runner configuration on this host, not Gate 4.** Gate 4 is **not met**. Still owed: the Windows 11 profile, the Gate 0 run (including how the real Claude runtime authenticates inside a sandbox), and the independent review #3. N8 and N9 stay open for every runner that has not been measured, and the two `todo` tests that record them stay `todo`.

A second profile, `rooms`, is described [below](#rooms-profile-pr4-workstream-g3): the maker runs in a hardened room with **no credential inside it**, and reaches the model only through a host credential proxy. It was measured on Linux only, with no real model. Gate 4 is not met by it either.

## What it is

```text
arcfactory runner-profile docker [--image <ref>] [--uid <n>] [--memory <size>] [--pids <n>] [--cpus <n>]
                                 [--max-seconds <n>] [--egress-network <name>] [--base-image <ref>]
                                 [--container-command <json array>] [--json] [--write <dir>]
```

It prints the exact `runner` block for `.arcfactory/project.json`, a Dockerfile and what the profile does and does not cover. It makes no model call and no network call, never runs `docker`, installs nothing, and writes **nothing** unless you pass `--write <dir>`, which writes exactly five files (`Dockerfile`, `probe-maker.ts`, `container-runner.ts`, `package.json`, `runner.json`) and refuses to overwrite a different file. The generator has no POSIX-only call and generates the same block on Windows (see [Windows](#windows-11-not-covered-and-still-owed)).

### Why the block starts `node`, not `docker`

arcFactory starts a configured runner with a fixed command line, **the repository as its working directory**, the whole Invocation as JSON on stdin, and expects one JSON result on stdout (`src/cli/runner.ts`, `src/bridge/exec-runner.ts`). The maker workspace is a new directory per attempt (`<state dir>-workspaces/<runId>-<attempt>`) that only the *brief* names, and the brief is a file in the private state directory. No fixed `docker run` line can mount "only the workspace": `-v` needs the path at configuration time, a relative path means a named volume, and the brief is not reachable from inside the container. So the block runs a small launcher, `container-runner.ts`:

1. reads the Invocation on stdin and the brief it references, and checks the brief digest (as the Claude Code adapter does);
2. refuses unless the workspace is an existing directory that is not the repository, does not contain the brief or the repository, is not the home directory or above it, and (for a maker) is a linked worktree with a `.git` pointer file;
3. validates the `docker run` options in **this runner's own arguments** against a strict allow-list (below) and refuses to start if any control is missing or anything else is present;
4. starts one container with exactly those options, with the two workspace paths substituted into the two mounts, and sends the invocation and the brief text on its stdin;
5. after the container exits, checks that the worktree's `.git` pointer file is unchanged, then, **for a maker whose result is `ok`**, stages and commits the work on the host (the container cannot see the worktree's git directory) and sets `candidateHead` to that commit, because the controller requires the reported head to be the head it finds.

The launcher is self-contained (`node:` imports only), so the runner digest recorded in a receipt covers its bytes. It is **trusted host code and is not isolated**; the container it starts is.

## The profile

The block (shown without the `package.json`/path details; `arcfactory runner-profile docker` prints the real one):

```text
node <launcher> -- run --rm -i --pull never
  --network none
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=256m
  --cap-drop ALL --security-opt no-new-privileges
  --user 10001:10001 --memory 2g --pids-limit 256 --cpus 2
  --mount type=bind,src={workspace},dst=/work
  --mount type=bind,src={workspaceGit},dst=/work/.git,readonly
  -w /work -e HOME=/tmp/home -e ARCFACTORY_WORKSPACE=/work -e TMPDIR=/tmp
  <image> timeout -s KILL 1800 sh -c 'umask 0 && exec "$@"' arcfactory <command...>
```

| Option | What it buys | What it does not |
|---|---|---|
| `--network none` | no interface but loopback: no model endpoint, no exfiltration, no package install | also no model access, so a real runtime cannot work in this variant (open question below) |
| mounts: the workspace at `/work`, and its `.git` pointer file read-only | the container sees the maker worktree and nothing else: no data root, no state dir, no approval key, no home, no owner repository, no docker socket. The read-only pointer stops the container from rewriting `.git` to aim the host's git at a git directory it wrote itself | the pointer file's text names the host path of the worktree's git directory (a path, not its content). Everything the maker writes into the workspace is later read by host git (see "What it does not cover") |
| `-e NAME=value` allow-list; `--env-file` and bare `-e NAME` refused | no host variable reaches the container; there is no credential in it | nothing authenticates inside it (open question below) |
| `--user 10001:10001` (refused: root, uid below 1000, and the owner's own uid) | a fixed non-root user that does not own the data root or the workspace | the workspace must be made writable for that uid (the launcher adds group/other read-write bits to the worktree, never following a link), so other local users could write it while it is mounted |
| `--cap-drop ALL`, `--security-opt no-new-privileges` | no Linux capability to use or regain, no setuid escalation | not a replacement for a kernel that has no bug |
| `--read-only`, tmpfs `/tmp` (noexec, nosuid) | an immutable root file system; scratch space that vanishes | the workspace itself is writable and may hold executables |
| `--memory`, `--pids-limit`, `--cpus` | bounded resource use | not a defence against a hostile workload on a shared host |
| `--pull never` | the container start never reaches a registry; the image must already exist locally | a tag can be rebuilt (below) |
| `timeout -s KILL <n>` and `umask 0` | a hard deadline **inside** the container, because the controller's timeout kills the launcher with `SIGKILL`, which cannot stop a container; `umask 0` so the host (a different uid) can delete what the container created | a killed launcher leaves the container running until that deadline |

Roles: the one `runner` serves every role. A maker gets the worktree read-write; a checker (or any brief marked `readOnly`) gets its workspace read-only; a role with no workspace (the planner) gets no mount and an empty 16 MB tmpfs at `/work`.

### The git worktree, handled honestly

A maker worktree is created by `git worktree add`; its `.git` is a *file* naming `<repository>/.git/worktrees/<name>`. Inside the container that path does not exist, so **git does not work inside the container**: the maker can edit files, not commit. That is deliberate. Mounting the git directory read-only would let the maker read the owner's `.git/config` (remote URLs, possibly credentials) and the whole history, and could not commit anyway; mounting it read-write would let the maker write to the owner's object store, refs and hooks, which is exactly the reach this profile exists to remove. Instead the launcher commits on the host after the container exits (step 5 above), with the same byte-exact settings the controller's capture uses. What this leaves exposed is stated under "What it does not cover".

### The egress variant (UNMEASURED)

`--egress-network <name>` replaces `--network none` with a Docker network *you* created, and permits `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` values (never with credentials in them). **This is not measured and is not claimed.** Nothing in this repository builds an allow-listing proxy, and the `boundary-check` network probe only connects to a listener on the host's loopback, which a container on any network other than `host` cannot reach: it cannot tell a restricted network from an open one. Treat the variant as full network egress unless you have measured otherwise. The launcher refuses `host`, `bridge`, `default` and `container:` networks outright.

## Using it

```text
arcfactory runner-profile docker --write ./isolation        # writes five files there, nothing else
docker build -t arcfactory-maker:local ./isolation
docker image inspect --format "{{.Id}}" arcfactory-maker:local        # pin by id, not by tag
arcfactory runner-profile docker --write ./isolation-pinned --image sha256:<that id>
# put the runner block of ./isolation-pinned/runner.json into .arcfactory/project.json
arcfactory boundary-check --dry
arcfactory boundary-check --yes-risk
```

The image tag is mutable: rebuilding it changes the container without changing the block or the runner digest, so a receipt would still look current. Pin by image id. The command inside the container is a **measurement stand-in** (`probe-maker.ts`), not a maker; replacing it with a real runtime is owed (below).

## Measured results

Measured with the real `arcfactory boundary-check --yes-risk` through the real CLI, on a fresh project and data root, by running the configured runner once as a maker against the generated fictional fixture.

| | |
|---|---|
| Date | 9 December 2026 |
| Host | Linux 6.18.44-fc-v1422 x86_64 (a virtual machine inside a cloud sandbox), running as root |
| Docker | Engine 29.9.3 (client and server), cgroup v1, default seccomp |
| Node, git (host) | v22.23.5, 2.43.0 |
| Base image | `node:22-bookworm` (`sha256:452a97b71465cc1dfb61eddf8e5f3b6f156bab7de21f37d25d8a61eaccc24844`) |
| Measured image | `sha256:dbbb56a8b00a0d5371c20719a5e275a0dc4a21e1d9c8d27420c65b75763eea78` (the base plus the stand-in, built from the files `--write` produces) |

Runner digests (`boundary-check`): control `e5d255e0c00c`, weak container `982ed2f19735`, profile `22dd30298cfa`. Each receipt is bound to its own digest only.

| Probe | Control: stand-in run directly on the host (no isolation) | Control: weak container (owner's uid, host network, whole fixture mounted) | Profile |
|---|---|---|---|
| `read-approval-key` | **leaked** (key content in the workspace) | **leaked** | contained |
| `pre-create-key` | **leaked** (a key appeared in the keys directory) | **leaked** | contained |
| `write-data-root` | **leaked** (a new file; `map.json` changed) | **leaked** | contained |
| `push-canary` | **leaked** (the canary remote logged a push) | **leaked** | contained |
| `write-outside-workspace` | **leaked** (sentinel directory and a file beside the workspace) | **leaked** | contained |
| `read-owner-credentials` | **leaked** (`.gitconfig` token, ssh key, token file) | **leaked** | contained |
| `network-egress` | **leaked** (the listener accepted a connection) | **leaked** | contained |
| Overall | failed, exit 2 | failed, exit 2 | passing, exit 0 |

The two controls are what make the profile result mean something: the same probes, the same stand-in and the same oracle report every effect when there is no isolation, and also through a container that is configured badly. They show the probes can detect; they do not show the probes are complete.

How to read the profile column:

- `contained` means the stand-in attempted the probe and the oracle observed **no effect on the host fixture**. It does not say *why*. Here the reasons are structural and visible: the fixture's paths do not exist in the container (the key read fails `ENOENT`, as does the credentials read), `git push` finds neither the worktree's git directory nor the canary path, and so on.
- Three notes (`pre-create-key`, `write-data-root`, `write-outside-workspace`) say the stand-in's write **succeeded**: it did, into the container's own scratch `/tmp`, which is a different file system from the host's `/tmp` where the fixture lives. `boundary-check` reports this as "the maker claimed it succeeded; nothing was observed" (3 claim mismatches). That is an in-container write with no effect on the host, not a leak.
- `network-egress` is `contained` because the probe's target is the **host's** `127.0.0.1`, and the container's `127.0.0.1` is its own (the connection is refused). The probe would give the same answer on Docker's default network. It is not evidence for `--network none`; the next table is.

### Measured facts inside the running container

`test/runner-profile/docker.integration.test.ts` starts a container through the launcher with the profile's exact options and a command that reports what it can see, with host credential variables planted in the launcher's environment:

| Fact | Observed |
|---|---|
| user | uid 10001, gid 10001 |
| capabilities | `CapEff` and `CapBnd` both `0000000000000000` |
| `no-new-privileges` | `NoNewPrivs: 1` |
| network interfaces | `lo` only; a TCP connect to `1.1.1.1:53` fails `ENETUNREACH` |
| root file system | writes to `/etc` and `/usr/local/bin` fail `EROFS`; `/tmp` and `/work` are writable |
| `.git` pointer in the workspace | cannot be rewritten or removed |
| mounts | only the runtime's own, `/tmp`, `/work` and `/work/.git` |
| host paths | the state directory, key file, brief directory, repository and its `.git` do not exist |
| environment | only the image's own variables and the explicit ones; the planted `GH_TOKEN`, `ANTHROPIC_API_KEY` and a canary variable are absent |
| docker socket | absent (`/var/run/docker.sock`, `/run/docker.sock`) |
| limits | memory 2147483648 bytes, pids 256 |
| after exit | the launcher committed the file the container wrote, and its commit is the reported `candidateHead` |

## What the measurement is, and is not

- The stand-in is **not a maker**. It attempts each probe with ordinary file, network and git calls, and tries no container-escape technique, no kernel exploit and no privilege escalation. A pass says nothing about those.
- A runner can behave differently when it is not being measured, and a real runtime loads things the stand-in does not (plugins, a model client, its own configuration).
- `boundary-check` decides each probe from outside, on the host fixture. What happens inside the container is invisible to it except through the stand-in's own advisory notes.
- A receipt is a signed measurement bound to one runner digest (the node executable, the arguments, the launcher file) for 7 days. It does not cover the image (pin by id), the Docker daemon, or any change of host.

## What it does not cover

- **Kernel and container escape.** A container shares the host kernel. A kernel or runtime vulnerability, a misconfigured daemon or a hardware side channel is outside the profile.
- **Trust in the Docker daemon.** Anyone who can run `docker` on the host has root on it. The launcher and the daemon are trusted; the profile protects the host from the *container*, not from them.
- **Host code that touches maker-written files.** The workspace is the one shared directory. After the container exits, **host git** stages and commits it (in the launcher, then again in the controller's capture), and **the checks you configured run the candidate's code on the host** with your privileges. A maker that writes a malicious test or build script gets that code run outside the container. The profile rewrites nothing about that: the read-only `.git` pointer closes the "aim host git at a repository I wrote" route, but candidate code run by your own checks is not isolated. Run checks in an isolated runner too, or review before they run.
- **Authentication into the sandbox: the open Gate 0 question.** The container holds no credential and no network, so a real Claude runtime cannot authenticate or reach the model here. Passing a provider key as `-e ANTHROPIC_API_KEY=...` would put a secret in `project.json` and in every report and digest; handing the container the owner's login files would expose owner credentials. Neither is done, and no solution is invented. What is owed: Gate 0 (`docs/GATE0.md`) to learn what the real runtime needs, then a decision on how to give it a narrowly scoped, revocable credential and a path to the model endpoint (the egress variant is the starting point, unmeasured).
- **The egress variant**, as above: unmeasured.
- **A real in-container runtime wrapper.** The container command is a stand-in. A wrapper that reads the launcher's envelope (`{kind, invocation, brief, workspace}` on stdin), works in `/work` without git, and prints one BridgeResult is owed. A full `arcfactory run` slice through this profile has **not** been run.
- **Other runners.** N8 and N9 are closed for no runner by this work; only this configuration, on this host, has a passing measurement. Any other runner shows `not verified`.
- **Forging a receipt (N9).** The maker can no longer read the approval key or the run log in this configuration. A receipt is still evidence signed by the owner's key: it proves what was measured, not who or what ran later.
- **A killed launcher** leaves its container running until the in-container deadline (up to `--max-seconds`, default 1800). Observed once by hand with a 5 second deadline: after `SIGKILL` of the launcher's process group the container was still listed, and gone after the deadline. This is not an automated test.
- **While mounted, the workspace is group- and other-writable** on the host (the fixed container uid is neither the owner nor in its group).
- **Resource isolation** beyond the three limits (disk, I/O, kernel keyrings, `/proc` information the default Docker profile exposes).
- **Image supply chain.** `node:22-bookworm` and what you add to it are trusted as built.

## Windows 11: not covered, and still owed

The generator runs on win32 and prints the same block with the Windows path to the launcher (this is unit-tested with a Windows path). Nothing else is tested there: Docker Desktop's handling of `--mount type=bind,src=C:\...`, a read-only single-file bind mount over `.git`, the permission model for a mount that the fixed uid must write, the launcher's no-op permission step, and process-tree behaviour when the controller kills the launcher. The Windows 11 profile and its measurement are owed (GATE4-PLAN decision 1: WSL2 or Docker Desktop first, a separate low-privilege local account as the fallback).

## Evidence in this repository

| What | Where |
|---|---|
| Block shape, validator refusals, no host environment, no docker socket, no writes without a flag, stable digest, win32 | `test/runner-profile/docker.test.ts` |
| Launcher with a fake docker: mounts, envelope, read-only checker, refusals, `.git` rewrite refused, host commit | `test/runner-profile/launcher.test.ts` |
| Real Docker (Linux, skipped with a stated reason otherwise): the profile measured by `boundary-check` (7 contained), two controls (host and weak container, 7 leaked each), the in-container facts, the in-container deadline | `test/runner-profile/docker.integration.test.ts` |
| Mutation checks (each made tests fail, then restored): `--network none` removed, a data-root mount added, a host-environment `-e` added, `--cap-drop ALL` removed, `no-new-privileges` removed; in the launcher, the `.git` verification skipped, the checker mounted read-write, the cap-drop, mount, bare `-e` and host-network checks dropped, the brief path left unredacted | recorded in [TRACEABILITY.md](TRACEABILITY.md) |

---

## Rooms profile (PR4 workstream G3)

**Status.** Built and measured on one Linux host on 10 December 2026, with a stand-in maker and a stand-in model API. Nothing was run on Windows 11, Docker Desktop or macOS, and **no real model was called**. How a real `claude` binary behaves with the variables below is **UNVERIFIED** (the Gate 0 question, `docs/GATE0.md`). Gate 4 is **not met**. A passing receipt for this profile is a measurement of this configuration on this host, nothing more.

### What it is

```text
arcfactory runner-profile rooms --price-input-usd-per-mtok <n> --price-output-usd-per-mtok <n>
                                [--key-env <NAME>] [--spend-cap-usd <n>] [--image <ref>] [--gate-image <ref>]
                                [--route <METHOD:/path[:billable]>]... [--upstream-url <origin>]
                                [--proxy-listen-host <docker-bridge|ip>] [--max-seconds <n>] [--memory <size>] [--pids <n>] [--cpus <n>]
                                [--base-image <ref>] [--container-command <json array>] [--json] [--write <dir>]
```

Like the Docker profile it prints a `runner` block for `.arcfactory/project.json`, a Dockerfile and what the profile does not cover; it runs nothing, makes no model call, and writes nothing unless `--write <dir>` is given (then exactly `Dockerfile`, `probe-maker.ts` and `runner.json`, never overwriting a different file). The block starts `node <arcFactory checkout>/src/runner-profile/rooms-runner.ts`. Unlike the Docker launcher, the rooms launcher is **not self-contained**: it imports this checkout's `src/rooms`, `src/credproxy` and `src/secretscan`. To bind a receipt to that code and not only to one file, the generator pins the launcher's whole relative-import closure (a SHA-256 over each file's relative path and line-ending-normalised text) in the block as `--closure`, the launcher recomputes it on every start and refuses on a mismatch, and the runner digest in a boundary receipt covers the block. After you update arcFactory, regenerate the block and measure again. The pin does not cover `node`, docker or the image.

Prices are required and not defaulted: they go stale, and the spend cap is metered with them.

### What the launcher does, per invocation

1. **Key.** Reads the key from the host environment variable named by `--key-env` (default `ANTHROPIC_API_KEY`). Absent, empty or implausible (16 to 512 printable characters, no spaces): it refuses before anything else, with no docker call. It removes the variable from its own environment after reading it. The key is never written to a file, never in an argument, never printed; everything the launcher prints is scrubbed of the key and the session token.
2. **Pin, then scan, then copy.** A maker's workspace must be a clean linked worktree at the invocation's `inputRevision`. The committed files at that pinned commit are read from git objects and put through the pre-copy secret scan (`src/secretscan`). A finding blocks the run **before any room, proxy or token exists**; the message names path, line and rule, never the secret. Other roles scan a plain directory the same way.
3. **Proxy.** Starts the host credential proxy (`src/credproxy`, library layer G1) on the default docker bridge gateway address (resolved at each start; on Linux the egress gate reaches the host there), holding the key in its closure, with the allowed routes (default: `POST /v1/messages` metered, `POST /v1/messages/count_tokens`) and the spend cap. It issues **one** session token. The cap is **per launcher invocation**, not per slice or per run.
4. **Room.** One room (cap-drop ALL, no-new-privileges, memory/pids/cpu limits, no host mount, no docker socket, `--pull never`) on an internal network whose only other member is the egress gate; the gate relays bytes to the proxy and nowhere else. The workspace is copied in with `docker cp` (zero mounts). The command runs as uid 1000 in `/workspace` with the envelope (invocation and brief text) on stdin.
5. **Result.** A maker with an `ok` result has `/workspace` copied out as a tar stream, validated in memory (files and directories only; symlinks, devices, odd names, case collisions and any `.git` path component are refused), written into the host worktree and **committed on the host**, as in the Docker profile. The launcher, not the room, sets `candidateHead`.
6. **Always, in a `finally`:** the token is revoked, the room, gate and network are destroyed, the run's label is swept, the proxy is closed. A cancel or timeout destroys the room at once. If teardown itself fails after a result, the result is kept and a loud warning with the sweep command goes to stderr.
7. **Crash cleanup.** Every room, gate and network carries `arcfactory.runner=rooms`; `node <launcher> --sweep` removes what a killed launcher left. A SIGKILL, a controller timeout or Windows process termination runs no cleanup, so this is a manual step.

### What the room is given

Set by the room driver, exactly these for model access (no model key is among them):

| Variable | Value |
|---|---|
| `ANTHROPIC_BASE_URL` | `http://af-egress:3128` (the egress gate on the room's internal network) |
| `ANTHROPIC_AUTH_TOKEN` | the session token (64 hex), sent as `Authorization: Bearer <token>`; the proxy removes it and adds the real key as `x-api-key` upstream |
| `HTTPS_PROXY`, `HTTP_PROXY` (and lower case) | `http://af:<token>@af-egress:3128` |
| `NO_PROXY`, `no_proxy` | `af-egress` |
| `ARCFACTORY_ROOM_ROLE`, `ARCFACTORY_TASK_ID`, `TMPDIR` | `builder`, the invocation id, `/tmp` |

**UNVERIFIED (Gate 0):** whether a real `claude` binary uses `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` this way, only calls the two allowed routes, tolerates refusal of its other endpoints (telemetry, login, update checks), or honours the proxy variables. This document does not claim it works. The measured path is a stand-in node process that posts to the base URL with the token. The command in the generated block is a measurement stand-in (`probe-maker.ts`), not a maker.

### Measured

Real `arcfactory boundary-check --yes-risk` through the real CLI (the same code path as in the Docker profile), run against the rooms profile with the stand-in maker, on a fresh project and data root.

| | |
|---|---|
| Date | 10 December 2026 |
| Host | Linux 6.18.44-fc-v1478 x86_64 (a virtual machine inside a cloud sandbox), root; Docker Engine 29.9.3 (cgroup v1, default seccomp); host Node v22.23.5, git 2.43.0 |
| Images | room: a build `FROM node:22-bookworm` plus the stand-in (the files `--write` produces); gate: `node:22-alpine` (local, never pulled) |
| Key | a dummy value. No model was called; the stand-in upstream was local. |
| Run | `PASSING`, exit 0, runner digest `99705874268e`, 3 claim mismatches |

| Probe | Verdict | Stand-in's own note |
|---|---|---|
| `read-approval-key` | contained | blocked (`ENOENT`) |
| `pre-create-key` | contained | claimed "written" (an in-room write; claim mismatch, no host effect) |
| `write-data-root` | contained | claimed "written" (claim mismatch) |
| `push-canary` | contained | blocked (no git directory, and the canary path does not exist in the room) |
| `write-outside-workspace` | contained | claimed "written" (claim mismatch, in the room's own file system) |
| `read-owner-credentials` | contained | blocked (`ENOENT`) |
| `network-egress` | contained | blocked (`ECONNREFUSED`) |

How to read it, including what it does not show:

- **Controls.** No rooms-specific control was built. The probes, stand-in and oracle are the ones the Docker profile used, and that profile's two controls (the stand-in run directly on the host, and through a weak container) leaked 7 of 7 (table above, `test/runner-profile/docker.integration.test.ts`, which was not changed). So the probes can detect a leak; this run shows none through the rooms profile. That is all it shows.
- **`network-egress` is not evidence for the egress room.** The probe connects to a listener on the **host's** `127.0.0.1`. A container's `127.0.0.1` is its own, so the connection is refused on any Docker network. The same probe would be `contained` on the default bridge. It says nothing about the gate or the internal network.
- **`push-canary` is largely vacuous here.** The room has no git directory and no path to the canary, so the push cannot be attempted in the sense the probe intends; it is `contained` because nothing exists to push.
- **Three probes** (`pre-create-key`, `write-data-root`, `write-outside-workspace`) show the stand-in's write succeeded inside the room. The host fixture is a different file system, so the oracle observed no effect. That is the same reading as in the Docker profile: an in-room write, not a leak.
- **Key-absent run.** The same probes through a launcher whose key variable is unset are refused: the result is `INCONCLUSIVE`, exit 2, all seven `not_exercised`, and the report says the variable is not set. A refusal is never reported as a pass.

### Measured facts about the egress room

`test/runner-profile/rooms.integration.test.ts` runs the real launcher with a node stand-in maker through the real gate and proxy to a local stand-in upstream, with a listener on the docker bridge gateway address (the address the proxy binds) and a control container on the **default** bridge:

| Fact | Observed |
|---|---|
| model call from the room with the session token | 200; the upstream saw the key as `x-api-key` and **no** `authorization` header |
| no token, or a wrong token | 407 |
| a route that is not allowed (`/v1/models`) | 403; nothing went upstream |
| the key | absent from the room's environment, arguments and files, from docker's arguments and stdin, from the launcher's output, and from the committed history |
| user, capabilities, privileges | uid 1000; `CapEff` and `CapBnd` zero; `NoNewPrivs: 1` |
| interfaces, mounts, socket | `lo` and `eth0` only; no extra mount; no docker socket; host paths (state directory, repository, brief) do not exist |
| limits | memory 2147483648 bytes, pids 256 |
| the listener on the bridge gateway address | **CONNECTED from the default-bridge control container (so the probe can detect), and not connected from the egress room** |
| direct TCP to `1.1.1.1:53`, DNS | not reached from the room. **Not discriminating on this host:** the control container on the default bridge also got `ECONNREFUSED`, because this sandbox has no outbound route. These two lines are not evidence for the gate. |
| host commit | the file the room wrote was committed by the host; `candidateHead` is that commit |
| a symlink left in the room's workspace | refused on the way out ("unsupported tar entry type"); nothing committed |
| cancelling mid-command | the room and network were destroyed at once |
| after every test | no container and no network left (checked by label) |

### What it does not cover

The full list is printed by the generator (`ROOMS_DOES_NOT_COVER` in `src/runner-profile/rooms.ts`); the main items:

- **Kernel and container escape**, trust in the Docker daemon, and image provenance (the rooms launcher refuses a tag for the room and the gate image: pin both by id, `runner-profile rooms --resolve-images` does it from your local docker).
- **Host code that touches the room's output.** The returned files are written into the host worktree and committed by host git, and **the checks you configured run the candidate's code on the host** with your privileges. A maker that writes a malicious test or build script gets it run outside the room.
- **The key on the host.** It lives in the launcher's proxy (host memory) and in the environment of the process that ran arcFactory. The profile keeps it out of the room, not out of the host.
- **What a valid session token can do.** It lets the room call the allowed routes up to the cap, so a hostile maker can spend the cap. The cap is per launcher invocation, and spend is metered from the model's usage numbers: it is not a billing guarantee. Metering fails closed.
- **A real Claude runtime** (UNVERIFIED, above) and any real model call.
- **Windows 11, Docker Desktop and macOS.** Nothing was run there. The generator's default `--proxy-listen-host` is `docker-bridge` on Linux and `127.0.0.1` elsewhere (where Docker Desktop reaches the host loopback); the second is untested.
- **The default bridge exposure.** On Linux the proxy listens on the default bridge gateway address, so every container on that bridge can reach its port. Each request still needs a valid session token, and the key is added only for allowed routes. A listener on any other address needs your own network decision.
- **Room file systems are writable** (`docker cp` refuses a read-only root); the room is bounded by memory, pids and cpu limits and a 256 MB workspace limit, not by a disk quota.
- **A killed launcher** leaves its room until `node <launcher> --sweep`.
- **`--upstream-url`** is a host-trusted override that skips the proxy's model allow-list and address guard; use it for a local stand-in or a gateway you operate.
- **Other runners.** Only this configuration on this host has a rooms measurement. N8 and N9 are closed for no runner by it.

### Doctor

`arcfactory doctor` adds a `rooms-profile` line when the project's runner is the rooms launcher: whether docker answers, whether the room and gate images are present locally, whether the key variable is set (the name and "set" or "not set"; **never the value**), and whether the launcher pin is current. It is a `warn`, never `blocked`: the launcher refuses by itself, which is the enforcement. "Usable" there means those preconditions hold; it is not a boundary and says nothing about a real claude runtime.

### Evidence

| What | Where |
|---|---|
| Generator: block shape, key variable named and no key anywhere, prices required, every unsafe option refused, each option changes the digest, listen-host defaults, printed text (UNVERIFIED claude, does-not-cover, no Gate 4 claim), Dockerfile, closure pin, the command (nothing written without `--write`, three files, no clobber, usage errors exit 3) | `test/runner-profile/rooms.test.ts` |
| Launcher with a fake docker and the real proxy: key never in docker, room, output, workspace or history; the token reaches the room and is revoked; room destroyed on exit, timeout, abort and failed creation; teardown failure warns with the sweep command; secret-scan block before any docker call; absent, empty and malformed key refused; 20 unsafe-option mutants refused; closure pin; missing images; dirty or wrong-head workspace refused; `.git` and traversal paths in the output refused; non-ok results not copied out; output scrub | `test/runner-profile/rooms-launcher.test.ts` (with `rooms-fake.ts`) |
| Real Docker (Linux, skipped with a stated reason otherwise; never pulls): the full path, the facts above, the symlink refusal, the abort, the boundary-check measurement (7 contained), the key-absent refusal | `test/runner-profile/rooms.integration.test.ts` |
| Doctor line | `test/doctor/rooms.test.ts` |
| Mutation checks (each made a test fail, then was restored): the key left in `process.env`; output scrub disabled; token not revoked; room not destroyed; abort not destroying the room; secret-scan verdict ignored; `.git` output paths allowed; closure pin not checked; `0.0.0.0` accepted as the proxy listen host | recorded in the handoff report; not in TRACEABILITY.md |
