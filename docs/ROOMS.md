# Rooms and the credential proxy (library layer, PR4 workstream G1)

**Status, stated first.** This is library code with tests. It is wired into two places: the judge check ([JUDGE.md](JUDGE.md), workstream G2) and the `rooms` runner profile, which runs the maker in an egress room (workstream G3, [ISOLATION.md](ISOLATION.md#rooms-profile-pr4-workstream-g3)); no other runner profile or check uses it, and it does not change the boundary status: **Gate 4 is not met** ([ADR-004](ADR-004.md)). Everything measured below was measured on one Linux host on 10 December 2026 (Docker 29.9.3, cgroup v1, Node 22.23.5). Nothing was measured on Windows 11, and nothing here has made a real model call.

The code is adapted from the author's own MIT project VeriFact (`src/rooms`, `src/proxy`, `src/util`) and rewritten to this repository's rules (see `NOTICE`). VeriFact's second room backend, the Docker sandboxes (`sbx`) driver, is **not** ported.

## What is here

| Path | What it is |
|---|---|
| `src/rooms/types.ts` | `RoomDriver` (`create`, `copyIn`, `run`, `copyOut`, `destroy`), the room options and the env allow-list |
| `src/rooms/container-driver.ts` | `HardenedContainerDriver`: one hardened Docker container per room, files only by `docker cp` |
| `src/rooms/docker-args.ts` | the refusal list for docker options, the room invariants checked on the exact list about to be sent, the limit flags |
| `src/rooms/egress-gate.ts` | the egress gate: a read-only relay container that forwards to the host credential proxy and nowhere else |
| `src/rooms/transfer.ts`, `tar.ts` | path and tree guards for what goes in and comes out; a strict tar reader and writer (files and directories only) |
| `src/rooms/exec.ts` | a command runner that resolves programs from absolute, trusted PATH entries only |
| `src/credproxy/` | the host credential proxy: short-lived session tokens, allowed routes, address guard, spend cap, usage meter |

## What a room is

A room is a container created with `--cap-drop=ALL`, `--security-opt=no-new-privileges`, a pids limit, a memory limit with swap pinned to it and a cpu limit, from an image that must already exist locally (`--pull never`). It has no bind mount, no volume, no published port and no Docker socket, and the driver refuses any option that would add one. By default it is on `--network=none`.

A room with egress is on its own `--internal` network whose only other member is the gate. The gate holds no token and no key; it relays bytes to the credential proxy's port on the host. The room's environment carries a session token (`ANTHROPIC_AUTH_TOKEN`) and proxy variables, never a model key. A `judge` room can never have egress and can never be issued a token.

Two honest deviations from "everything read-only":

- **Room root file systems are writable.** `docker cp` refuses a container whose root is read-only, even for a tmpfs path (measured: "container rootfs is marked read-only"), so `--read-only` is used on the gate, not on rooms. Rooms are bounded by the memory and pids limits instead.
- **The room's own writable layer is not size-limited** by this driver (Docker's `--storage-opt` is not portable).

What crosses the boundary is checked: a host tree with a link or special file is refused on the way in; a room tree with one is deleted and refused on the way out; tar archives are parsed and validated in memory (links, devices, traversal, absolute and Windows-unsafe names, case collisions) before anything is written.

## The credential proxy

`startCredentialProxy` listens on the host. A room presents a session token: 256 random bits, valid for one hour by default (a caller can give a shorter lifetime, at most 24 hours), kept only as a digest, refused after expiry or `revokeToken`. For a valid token on an allowed route (default: `POST /v1/messages` and `POST /v1/messages/count_tokens`, optional simple query) the proxy removes every credential the room sent, adds the real key in the configured header, and relays to the upstream. Other methods, paths, traversal, encoded dots and absolute-form targets are refused. The default upstream must be on the model allowlist, and its resolved addresses are checked (loopback, private, link-local, CGNAT, multicast, reserved, IPv4-in-IPv6) and pinned for the connection. A `prep` room may open CONNECT tunnels to allowlisted package hosts on allowed ports; no other role may.

Spend is metered from the response's usage numbers and capped, but the cap is **advisory, not a ceiling** (independent review #3, D5): one price pair from the configuration applies to every request and the proxy does not read the request body, so a room that picks a dearer model is under-metered by the price ratio, and cache-write tokens are priced at the plain input rate although they bill higher. Read the figure as an estimate. Model calls are serialized, so a burst overshoots the cap by at most one call. Metering fails closed: a successful answer with no usage numbers, a dropped connection or a timeout may have been billed, so the budget is closed and later calls get 402.

The key lives only in the proxy's closure. It is not in an event, a response, a header or the proxy object. `events` records what was allowed and refused and holds no token.

## Images are pinned by id (review #3, L4)

The launcher refuses to start unless the room image and the gate image are named by content: a local image id (`sha256:<64 hex>`) or a repository digest (`name@sha256:<64 hex>`). A tag is refused with the commands that fix it. The ids are arguments in the `runner` block, so they are part of the runner digest a boundary receipt is bound to: a different image is a different digest and the old receipt no longer matches. For an id the launcher also asks docker for that image and refuses if docker reports a different id, and the room runs the id, not a tag, so a tag that moves between the check and the start cannot change what runs.

`arcfactory runner-profile rooms ... --resolve-images` asks your local docker for the id of each tag (read-only, never pulls) and prints the block with the ids. **Existing profiles:** a block that names a tag stops working until you regenerate it with `--resolve-images`, put it in `.arcfactory/project.json`, and run `arcfactory boundary-check` again (the digest changed, so the old receipt reads as not matching). Nothing else about a profile or a receipt changes. `arcfactory doctor` says so.

What this does not do: it trusts the image as built (no provenance or signature check), and a registry digest is trusted as docker resolves it.

## Run-level spend cap (`maxSpendUsd`)

Set `maxSpendUsd` in `.arcfactory/project.json` to stop a run on spend. After every role call that returns a result the controller records a `role.usage` event, and before each maker attempt it adds them up; once the total reaches the cap the run stops as blocked, with the figure and the cap in the reason, and no further maker call is made. Raise the cap and run the slice again to go on.

What the number is, honestly:
- With the rooms profile, the launcher writes the credential proxy's meter into the result (`usage.source: "proxy"`), replacing anything the room printed. It is an estimate from the token counts in model responses and your configured prices; pass `--model` so a dearer model cannot be under-metered.
- A runner that is not the rooms profile can report `usage` itself. It is then recorded as `source: "runner"`: the runner's claim, not a measurement. A runner that reports nothing is not metered, and the cap never fires for it.
- The cap is checked between maker attempts. A call already running when the cap is crossed is not interrupted; the rooms launcher's own per-invocation cap (`--spend-cap-usd`) still bounds that call.
- It is per run. A new run of the same slice starts from zero.

## Linux note

The gate reaches the host as `host.docker.internal` (added with `--add-host=...:host-gateway`, so it resolves on Linux too). On Docker Desktop that name reaches the host's loopback. On Linux it resolves to the bridge gateway, so a proxy bound to `127.0.0.1` is not reachable there: bind it to the bridge gateway address (`listenHost`), as the integration test does with the default bridge (`172.17.0.1` here). This is the owner's decision per host; nothing chooses it automatically.

## Evidence

| What | Where |
|---|---|
| Exact docker options, every refusal, the egress options and the gate | `test/rooms/docker-args.test.ts` |
| The driver against a fake docker executable: lifecycle, timeout, cleanup after a failed create, retryable teardown, sweep, link handling, tar transfer | `test/rooms/container-driver.test.ts` (with `fake-docker.cjs`) |
| Tar and path guards, the command runner | `test/rooms/tar.test.ts`, `test/rooms/exec.test.ts` |
| Proxy against a local stand-in upstream: token accepted, wrong, expired and revoked rejected, routes, spend cap, metering, key never visible, address guard, CONNECT | `test/credproxy/proxy.test.ts`, `test/credproxy/units.test.ts` |
| Real Docker (Linux only, skipped with a stated reason otherwise): options as the daemon reports them, no capability, no network, no docker socket, host variable absent, copy in and out, an egress room that reaches a stand-in model API only through gate and proxy, key absent from everything the room sees, nothing left behind | `test/rooms/docker.integration.test.ts` |

The live test needs a reachable daemon and `node:22-alpine` (or `ARCFACTORY_TEST_ROOM_IMAGE`) already present; it never pulls.

## Not covered

- Kernel and container escape, trust in the Docker daemon (anyone who can run `docker` has root), and image provenance.
- Windows 11, Docker Desktop, and macOS: not run.
- Any real model: the proxy was exercised against a local stand-in only. Usage parsing follows the Anthropic message format as VeriFact implemented it and was not checked against the live API here.
- The `sbx` driver.
- Wiring: only the judge check starts a room (G2, offline, no egress). Nothing starts the credential proxy or an egress room yet (G3).
