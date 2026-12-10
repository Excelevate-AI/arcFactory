# The factory floor: `arcfactory floor`

A read-only picture of the factory, for a person who did not run the job. It answers four questions from the first screen: what is blocked, whose turn it is, the one command to run, and how much of the claim is observed versus simulated. It is **alpha**: your own repositories only, not safe for client code or unattended runs, and Release Gate 4 (boundary) is not met (ADR-004). The page says so, always, and no input can remove that sentence.

```
arcfactory floor [--static] [--out <file>] [--open] [--port <n>]
```

| Form | How | What you get |
|---|---|---|
| Static snapshot | `--static`, or any `--out <file>` | One self-contained HTML file (no network, no external file, one inline style block, one inline script block). It does not update; it says when it was generated and from how many events. Default path: `<data root>/floor/<project>/floor.html`, outside the repository. |
| Live view | neither flag | A server on `127.0.0.1` only, behind a per-session token, that re-renders when the run log, the map or the recipe changes. Stop it with Ctrl-C. `--port` picks the port (default: any free one). |

`--open` opens the page in your default browser with a fixed argument vector (`xdg-open`, `open`, or `rundll32 url.dll,FileProtocolHandler`; never a shell string). If that fails, the path or URL is printed anyway. `arcfactory demo` writes a snapshot of its own run to `<demo dir>/floor/floor.html` and checks it (see "In the demo").

## What the page shows

Read it top to bottom, then left to right.

1. **Header.** Project, outcome, and a pill that says "Static snapshot: does not update" or the live connection state. A demo or fixture adds a line, `SIMULATED DEMO DATA`, before anything else.
2. **What needs you next.** One sentence, whose turn it is, why, and, where the status model names one, the exact command with a copy button. The button copies text. Nothing on the page runs it.
3. **Things to know.** Only when there is something: a map that could not be read, or a warning the status model raised, such as a forged or unsigned approval that was ignored. At most 20 are shown.
4. **Honest boundary banner.** Always visible, never collapsed: boundary `verified for this runner` or `NOT VERIFIED` with the reason, the fixed Gate 4 sentence, the fixed alpha sentence, the plan approval state, the approval key state, and the requirements ledger (`approved`, `STALE`, `NOT APPROVED`, `problems`, `not checked`, or `not used` when the map does not opt in; see `docs/REQUIREMENTS.md`). A slice that declares `covers` shows one chip per requirement id; the chips say which requirements the plan assigns to it, not that a check tests them.
5. **The line.** Eight stations, left to right: Map, Ready, Maker, Checks, Checker, Repair, Owner review, Packet, plus an explicit **Unplaced** lane. A slice is a card at its station with its state (a word and a shape, never a colour alone), attempt number, candidate head, check receipts, the hidden-test judge verdict when the slice has a judge check, checker verdict, what it waits on, and a disclosure that opens its attempts, receipts, findings and packet. The judge verdict is one of `passed`, `failed`, `could not check (not a pass)`, `stale`, `not run yet` or `receipt unavailable`, with requirement ids and a fixed reason code and nothing from the hidden tests (no test id, name, file, source or output). A judge pass is shown only for a receipt bound to the suite the owner approved now; any other receipt shows as `stale`.
   Each card also shows **Checked** and **Not checked** counts, and its disclosure lists them, split as the proof packet splits them. "Checked" means the check, the hidden-test judge or the checker ran on the current candidate and gave an answer, a pass or a fail; a failed check is listed there and still counts against the slice. "Not checked" is everything that did not run or gave no answer (blocked, stale, unavailable, planned, `could not check`, a checker that has not run), and none of it is a pass. The lists are built from the card's own views, so they add no second judgement, and a judge line carries only requirement ids, a verdict word and the fixed reason code. The boundary and the requirements ledger are project-level and stay in the banner.
6. **Log.** Exactly the events the page cites, in order, each reachable by link from the claim that cites it.
7. **Footer.** What the page was generated from: event count, last event, a digest of the log it read.

**Evidence before opinion.** Every claim on a card or in the banner names the event numbers it rests on (`event 35`, linked to the Log). A claim that rests on no event says why in words: it is read from the project map, it is the absence of an event, or it is a fixed project rule. Unverified or simulated facts are labelled as such.

**Nothing is hidden.** A slice whose state this version of the floor does not know, a slice the log names but the map does not, and a slice with no readable map all go to the Unplaced lane with a reason. They are never dropped and never forced into a station. Labels that are not arcFactory labels (`accepted`, `merged`, `deployed`) land there too.

## It is derived, never authoritative

`buildFloorModel` (`src/floor/model.ts`) is a pure function of the same inputs `arcfactory status` reads: the recipe, the map, the private run log (opened read-only: nothing is created, repaired or locked), the signature check over approvals, the boundary evidence for this runner, the approval key's state, and whether a run holds the writer lock. There is no second store and no cache file. A slice's state is computed by running the status projection over that slice's own events. Approvals count only with a valid signature, as everywhere else. Deleting every floor file loses nothing.

One rule worth knowing: an `export_packet` approval that is still open in the log is not shown as waiting once the packet was exported after it, because the export is what it was waiting for. Any other open approval, or an export asked for after the export, still shows.

## It cannot act

There is no approve, run, merge, push, form, or `fetch` that sends a body in the page. The only controls are: skip link, links, disclosure, and a button that copies a command to your clipboard (with a visible, spoken confirmation). Tests assert the absence of `<form`, `method=`, `action=`, inline event handlers, `style=` attributes and any mutating `fetch` in every state, and the server answers only `GET` and `HEAD`. This is a security property: an approval click would be a path around the signed ledger. Accepting, merging and deploying stay with a person, outside arcFactory.

## Defences of the live server

| Concern | What it does |
|---|---|
| Who can connect | Binds `127.0.0.1` only. A 128-bit random token is printed once in the URL. The first request with `?t=` is answered with a redirect to the token-free URL and a cookie (`arcfactory_floor`, `HttpOnly`, `SameSite=Strict`, `Path=/`). Without the token or cookie every route is 403. Tokens are compared with `timingSafeEqual` over SHA-256 digests. |
| DNS rebinding | The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (else 421). A present `Origin` must equal `http://<host>` (else 403). |
| Verbs and CORS | `GET` and `HEAD` only (else 405 with `Allow`). No CORS headers are ever sent. |
| Reach | Four routes: `/`, `/fragment`, `/events`, `/healthz`. Anything else is 404. The server module imports no file-system API, so it cannot serve a file; a test plants a canary file and requests it by several path forms. |
| Headers | `Content-Security-Policy` (a hash of the one style block and one script block, `default-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `connect-src 'self'`, and `frame-ancestors 'none'` in the header), `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. |
| Updates | Server-sent events with a version token and a heartbeat, a cap on open streams, cleanup on disconnect, and a 3-second polling fallback. The client swaps `<main>` and `<footer>` and keeps open disclosures, scroll position and the focused element. |
| Project text | Everything from the log, the map and the recipe is escaped, and control characters are cleaned, before it reaches markup. There are no inline `style=` attributes or event-handler attributes, which is what lets the CSP be a hash and not `unsafe-inline`. |

The live view is **unsuitable for a confidential repository on a shared host**: any local process can still see loopback traffic or reach the port. The token and the Host and Origin checks reduce that; they do not remove it. The command prints this once when it starts.

A snapshot contains local paths and log text. Read it before you share it.

## Accessibility: what was built and what was not claimed

Built: a skip link; headings and landmarks; a real `<ol>` for the line; keyboard-operable disclosures and buttons; a visible focus ring on every stop, including on the dark banner; a copy confirmation in a polite live region; state shown by a shape and a word in addition to colour (the shapes are inline SVG); light and dark palettes; `prefers-reduced-motion`, `prefers-contrast: more` and `forced-colors` handling; a single-column layout down to 320 px; the open/closed state of a slice, the scroll position and the focused element kept across refreshes.

Checked by machine: `test/floor/contrast.test.ts` computes the WCAG ratio of every foreground and background pair in the palette (defined once, in `src/floor/tokens.ts`) and fails below 4.5:1 for text and 3:1 for focus rings and borders that carry meaning. `scripts/floor-visual-check.mjs` (manual; see below) measures computed contrast in a real browser, walks the page by keyboard, and takes screenshots.

**Not claimed.** This is not a statement of conformance to WCAG or any other standard. A script on one browser is not a screen-reader test. **Owed:** a screen-reader and keyboard pass on Windows (NFR-06), and a timed readback by someone who did not run the job (NFR-05, NFR-09: "a stranger can say what is blocked from the first screen"). Neither has been done, and `docs/TRACEABILITY.md` lists them as owed.

## Manual visual check

```
npm i -g playwright && npx playwright install chromium      # yours to install; not a dependency of this repository
NODE_PATH="$(npm root -g)" node scripts/floor-visual-check.mjs [--out <dir>]
```

It runs the real demo, renders the demo's snapshot and a fixture that shows every state, and for each of three widths (1440, 768, 390) in light and dark: takes a full-page screenshot, and checks for no sideways scroll, no console error, the skip link as the first stop, a visible indicator on every stop of a keyboard walk, Enter on a summary toggling its details, and computed text contrast. It also checks reduced motion, forced colours, and a 320 px window. It prints the screenshot paths. **Look at them**: it cannot judge a layout. `npm test` never needs a browser.

The two pictures in the README (`docs/assets/floor-demo-light.png`, `docs/assets/floor-phone-dark.png`) are viewport crops of the demo's snapshot taken this way. They show simulated data.

## In the demo

`arcfactory demo` builds the floor from the demo's own log and signed records, writes `<demo dir>/floor/floor.html`, prints the path, and lists it among the artifacts. It then prints a separate block of six floor checks, OBSERVED by the harness over the snapshot it wrote, with the data they show SIMULATED: the file is self-contained and has no form; it carries `SIMULATED DEMO DATA` and the Gate 4 sentence; every map slice stands at exactly one station or in Unplaced; S1 shows the final candidate; every event number the page cites exists in the log; and building the floor left the run log byte-identical. The walkthrough's own 19 assertions are unchanged and counted apart. A failing floor check fails the demo.

## Known limits

- Static snapshots are as old as the command that wrote them. Only the live view follows the log.
- The live view re-renders the whole model on each change; it is built for one project and one reader.
- Loopback is not a sandbox (see above). Do not run the live view on a shared host for a confidential repository.
- The model shows what the log and signed records say. It does not run checks, re-verify a candidate, or measure containment; a boundary receipt is a measurement of one configuration at one time, not a guarantee.
- One browser (Chromium via Playwright) was used for the visual check. Safari, Firefox, assistive technology and Windows 11 were not.
- The doctor's items are not on the page; run `arcfactory doctor`.
