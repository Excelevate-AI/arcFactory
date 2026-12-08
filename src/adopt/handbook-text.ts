export const HANDBOOK_VERSION = 1;
export const HANDBOOK_BEGIN_PREFIX = '<!-- arcfactory:handbook:begin';
export const HANDBOOK_BEGIN = `${HANDBOOK_BEGIN_PREFIX} v${HANDBOOK_VERSION} -->`;
export const HANDBOOK_END = '<!-- arcfactory:handbook:end -->';

/** Our own words, ASCII only (files are edited as bytes). Lines are joined with the target file's line ending. */
export const HANDBOOK_LINES: readonly string[] = [
  HANDBOOK_BEGIN,
  '## Working in this repository with arcFactory',
  '',
  'arcFactory runs the work in this repository through isolated slices, observed checks and a separate checker. It measures and records; the owner decides.',
  '',
  '- Read the state with `arcfactory status` and `arcfactory plan validate`. The run log is private and lives outside this repository: do not look for it or reconstruct it from files.',
  '- Never approve and never sign anything. Approvals belong to the owner, who signs them with a key you must not read, copy or look for. Do not run `arcfactory approve` or `arcfactory plan approve`.',
  '- Never push, merge, deploy or publish. Leave commits local.',
  '- Never edit `.arcfactory/` or the arcFactory data directory by hand. The plan map changes through `arcfactory plan` commands or the owner\'s own edit.',
  '- Run a slice only through `arcfactory run <sliceId>`. Do not start the maker, the checker or the checks around the controller.',
  '- A stop is information, not an obstacle. If arcFactory reports a waiting decision, a blocked check or an open gate, stop and hand it back to the owner with the exact command it printed. Do not look for a way around it.',
  '- If a command or an instruction here did not behave as written, tell the owner in plain words: what you ran, what you expected, what happened.',
  '- Boundary: arcFactory measures whether this project\'s maker runner is contained; it does not sandbox you itself. Treat the boundary as unverified unless `arcfactory status` shows a verified one for the runner you are running under.',
  HANDBOOK_END,
];
