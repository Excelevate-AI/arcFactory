// The sections of a pack and the order they are dropped in. Binding sections state what a role MUST know and are never shortened to fit a
// budget (only per-item evidence is capped, with a visible marker naming where to read the rest). Optional sections are ranked per role.
import type { OptionalId, PackInputs, PackRole, SectionId } from './types.ts';
import { capText, fence, field, isPlainToken, list, scrub, sortedStrings } from './text.ts';

/** Caps on evidence copied into a repair pack. Every cut leaves a marker. They are bytes of UTF-8. */
export const CAPS = {
  findingSummary: 600, findingAssertion: 1500, findingReproduction: 800, checkOutput: 1500,
  candidatePaths: 40, pathBytes: 200, itemBytes: 240,
} as const;

/**
 * The relevance order of the optional sections, most relevant first, per role. Documented in docs/PACK.md. The checker never gets `history`
 * or `notes`: what was tried and what the owner told the maker are not part of judging a candidate against its contract.
 */
export const OPTIONAL_ORDER: Record<PackRole, readonly OptionalId[]> = {
  maker: ['notes', 'dependency_outcomes', 'files', 'neighbourhood', 'neighbours'],
  repair: ['history', 'notes', 'dependency_outcomes', 'files', 'neighbourhood', 'neighbours'],
  checker: ['dependency_outcomes', 'files', 'neighbourhood', 'neighbours'],
};

/** Binding sections in the order they are rendered, per role. */
export const BINDING_ORDER: Record<PackRole, readonly SectionId[]> = {
  maker: ['rules', 'contract', 'requirements', 'scope', 'risk', 'checks'],
  repair: ['rules', 'contract', 'requirements', 'scope', 'risk', 'checks', 'repair'],
  checker: ['rules', 'contract', 'requirements', 'scope', 'risk', 'checks', 'candidate', 'verify'],
};

export interface Draft {
  id: SectionId;
  cls: 'binding' | 'optional';
  /** 1-based rank among this role's optional sections; 0 for binding. */
  rank: number;
  /** The section with no per-item cap (what `--section` prints). */
  full: string;
  /** The section as it goes into the pack: `full` with caps applied. Equal to `full` when no cap cut anything. */
  capped: string;
  /** A shorter rendition an over-budget optional section falls back to before it is omitted. */
  summary?: string;
}

const heading = (cls: 'binding' | 'optional', id: SectionId, note = ''): string => `## [${cls}] ${id}${note}\n`;

/** The command that prints one section in full. */
export function expandCommand(sliceId: string, role: PackRole, id: SectionId): string {
  return `arcfactory pack ${isPlainToken(sliceId) ? sliceId : '<sliceId>'} --role ${role} --section ${id}`;
}

// ---- standing text (ours, so it stands outside any fence) ---------------------------------------------------------------------------

const STANDING_RULES = [
  'Never push, merge, deploy or open a pull request: those belong to people.',
  'Never touch `.arcfactory/`, the arcFactory data root or the run log, and never read or write approval keys or signed records.',
];

const RULES: Record<PackRole, readonly string[]> = {
  maker: [...STANDING_RULES, 'Stay inside the workspace directory you were started in and change only paths inside the allowed scope.', 'Do not write a run log or other state inside the repository.'],
  repair: [...STANDING_RULES, 'Stay inside the workspace directory you were started in and change only paths inside the allowed scope.', 'Do not write a run log or other state inside the repository.'],
  checker: [...STANDING_RULES, 'You are read-only: do not edit, create or delete any file. The candidate is fixed.', 'Stay inside the workspace directory you were started in.'],
};

/** What only the checker is told. A maker pack never contains it (tested). */
export const CHECKER_VERIFY_LINES: readonly string[] = [
  'Judge the exact candidate named above against the acceptance items and the required checks, from the committed files in your workspace.',
  "You have been given the contract, not the maker's reasoning or summary; do not ask for them.",
  'For each acceptance item, say whether the candidate satisfies it and name the file or output that shows it.',
  'Report each problem as a finding: id, severity (blocker, major or minor), summary, the exact failed assertion, and reproduction steps or a command.',
  'Report any changed path outside the allowed scope. When guard flags are set, review each flagged path as the brief\'s guardFlags field describes.',
];

// ---- binding sections ---------------------------------------------------------------------------------------------------------------

function rules(role: PackRole): Draft {
  const text = `${heading('binding', 'rules')}${RULES[role].map((r) => `- ${r}`).join('\n')}\n`;
  return { id: 'rules', cls: 'binding', rank: 0, full: text, capped: text };
}

function contract(i: PackInputs): Draft {
  const acceptance = [...i.acceptance].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
    .map((a) => `${a.id} (observed by: ${sortedStrings(a.checkIds).join(', ') || 'no check'}): ${a.text}`);
  const body = [
    field('slice', i.slice.id), field('title', i.slice.title), field('owner', i.slice.owner), field('goal', i.slice.goal),
    list('acceptance', acceptance), list('constraints', sortedStrings(i.constraints)),
  ].join('\n');
  const text = `${heading('binding', 'contract')}${fence('contract', body)}`;
  return { id: 'contract', cls: 'binding', rank: 0, full: text, capped: text };
}

function requirements(i: PackInputs): Draft | undefined {
  const r = i.requirements;
  if (!r) return undefined;
  const items = [...r.items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((x) => {
    const head = `${x.id} (${x.kind}): ${x.text}`;
    return x.note ? `${head}\nnote: ${x.note}` : head;
  });
  const state = r.state === 'approved' ? `approved${r.digest ? ` (digest ${r.digest.slice(0, 12)})` : ''}` : `NOT APPROVED (${r.state}); a run would refuse until the owner approves it`;
  const text = `${heading('binding', 'requirements')}${fence('requirements', [`ledger: ${state}`, list('requirements this slice covers', items)].join('\n'))}`;
  return { id: 'requirements', cls: 'binding', rank: 0, full: text, capped: text };
}

function scope(i: PackInputs): Draft {
  const body = [
    list('depends on', sortedStrings(i.slice.dependsOn)), list('allowed paths', sortedStrings(i.slice.allowedPaths)),
    list('allowed data', sortedStrings(i.slice.allowedData), '', 'none beyond the repository'),
  ].join('\n');
  const text = `${heading('binding', 'scope')}${fence('scope', body)}`;
  return { id: 'scope', cls: 'binding', rank: 0, full: text, capped: text };
}

function risk(i: PackInputs, role: PackRole): Draft {
  const lines = [field('size', i.risk.size), list('gates that apply', sortedStrings(i.risk.gates))];
  if (role === 'checker') {
    const g = i.guard!;
    lines.push(
      `guard flagged: ${g.flagged ? 'yes' : 'no'}`, list('guard paths', sortedStrings(g.paths)), list('weakened-test findings', sortedStrings(g.weakened)),
      list('review paths (evidence is required for each)', sortedStrings(g.reviewPaths)),
    );
  } else {
    lines.push(
      "guard flags: none can be known before a candidate exists; the candidate's changed paths decide. A candidate that edits tests, CI or factory files, or the files below, is flagged for independent review.",
      list('files the checks read', sortedStrings(i.checkFiles)),
    );
  }
  const text = `${heading('binding', 'risk')}${fence('risk', lines.join('\n'))}`;
  return { id: 'risk', cls: 'binding', rank: 0, full: text, capped: text };
}

function checks(i: PackInputs): Draft {
  const items = [...i.checks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((c) => {
    const observes = i.acceptance.filter((a) => a.checkIds.includes(c.id)).map((a) => a.id).sort();
    const head = `${c.id}: ${c.kind}, ${c.required ? 'required' : 'optional'}, timeout ${c.timeoutMs} ms, observes ${observes.join(', ') || 'no acceptance item'}`;
    // A judge check runs no command: its tests are held by the owner outside the repository and are never shown to a maker.
    const argv = c.kind === 'judge'
      ? field('judge', 'hidden tests held by the owner outside the repository; they are not shown to you and cannot be run by you', '  ')
      : field('argv', JSON.stringify([c.command, ...c.args]), '  ');
    return [head, argv, ...(c.cwd ? [field('cwd', c.cwd, '  ')] : [])].join('\n');
  });
  const text = `${heading('binding', 'checks')}${fence('checks', list('checks the slice must satisfy (the owner configured these; a candidate is only as good as their receipts)', items, '', 'none'))}`;
  return { id: 'checks', cls: 'binding', rank: 0, full: text, capped: text };
}

function candidate(i: PackInputs): Draft {
  const c = i.candidate!;
  const paths = sortedStrings(c.changedPaths);
  const render = (limit: number): string => {
    const shown = paths.slice(0, limit).map((p) => {
      const s = scrub(p);
      const cut = capText(s, CAPS.pathBytes, 'head');
      return cut.omittedBytes > 0 ? `${cut.text}... [${cut.omittedBytes} bytes of this path omitted]` : s;
    });
    const rest = paths.length - shown.length;
    const body = [
      field('base', c.base), field('head', c.head), list(`changed paths (${paths.length})`, shown, '', 'none'),
      ...(rest > 0 ? [`[truncated: ${rest} more paths; the full list is: git diff --name-only ${scrub(c.base)} ${scrub(c.head)}]`] : []),
    ].join('\n');
    return `${heading('binding', 'candidate')}${fence('candidate', body)}`;
  };
  return { id: 'candidate', cls: 'binding', rank: 0, full: render(Number.MAX_SAFE_INTEGER), capped: render(CAPS.candidatePaths) };
}

function verify(): Draft {
  const text = `${heading('binding', 'verify')}${CHECKER_VERIFY_LINES.map((l) => `- ${l}`).join('\n')}\n`;
  return { id: 'verify', cls: 'binding', rank: 0, full: text, capped: text };
}

const SEVERITIES: readonly string[] = ['blocker', 'major', 'minor'];
/** Findings come from a role: an unknown severity (or `__proto__`) sorts last instead of breaking the order. */
const sevRank = (s: string): number => { const i = SEVERITIES.indexOf(s); return i < 0 ? 9 : i; };
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function repair(i: PackInputs, sliceId: string): Draft {
  const r = i.repair!;
  const expand = expandCommand(sliceId, 'repair', 'repair');
  const marker = (n: number, where: 'end' | 'start'): string => `[truncated, ${n} bytes omitted from the ${where}; read the rest with: ${expand}]`;
  const part = (label: string, value: string, max: number | null, indent: string, keep: 'head' | 'tail' = 'head'): string => {
    const s = scrub(value);
    if (max === null) return field(label, s, indent);
    const cut = capText(s, max, keep);
    if (cut.omittedBytes === 0) return field(label, s, indent);
    const m = marker(cut.omittedBytes, keep === 'head' ? 'end' : 'start');
    return field(label, keep === 'head' ? `${cut.text}\n${m}` : `${m}\n${cut.text}`, indent);
  };
  const render = (capped: boolean): string => {
    const findings = [...r.findings].sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || cmp(a.id, b.id)).map((f) => [
      `${f.id} [${f.severity}]${f.acceptanceId ? ` acceptance ${f.acceptanceId}` : ''}`,
      part('summary', f.summary, capped ? CAPS.findingSummary : null, '  '),
      part('assertion', f.assertion, capped ? CAPS.findingAssertion : null, '  '),
      part('reproduction', f.reproduction, capped ? CAPS.findingReproduction : null, '  '),
    ].join('\n'));
    const receipts = [...r.receipts].sort((a, b) => cmp(a.checkId, b.checkId));
    const failed = receipts.filter((x) => x.state !== 'pass').map((x) => [
      `${x.checkId}: ${x.state}${x.cause ? ` (${x.cause})` : ''}`, part('output', x.outputExcerpt === '' ? '(no output)' : x.outputExcerpt, capped ? CAPS.checkOutput : null, '  ', 'tail'),
    ].join('\n'));
    const body = [
      field('previous attempt', String(r.previousAttempt)), field('previous head', r.previousHead),
      list(`findings to resolve (${findings.length})`, findings), list('failed checks on that candidate', failed),
      list('checks that passed on it', receipts.filter((x) => x.state === 'pass').map((x) => x.checkId)),
    ].join('\n');
    return `${heading('binding', 'repair')}${fence('repair', body)}`;
  };
  return { id: 'repair', cls: 'binding', rank: 0, full: render(false), capped: render(true) };
}

// ---- optional sections --------------------------------------------------------------------------------------------------------------

function itemCap(s: string): string {
  const cut = capText(scrub(s), CAPS.itemBytes, 'head');
  return cut.omittedBytes > 0 ? `${cut.text}...` : cut.text;
}

function optional(id: OptionalId, rank: number, body: string, summaryBody?: string): Draft {
  const full = `${heading('optional', id)}${fence(id, body)}`;
  const draft: Draft = { id, cls: 'optional', rank, full, capped: full };
  if (summaryBody !== undefined) {
    const summary = `${heading('optional', id, ' (summary; the full text is available by expansion)')}${fence(id, summaryBody)}`;
    if (Buffer.byteLength(summary, 'utf8') < Buffer.byteLength(full, 'utf8')) draft.summary = summary;
  }
  return draft;
}

function optionalDrafts(i: PackInputs, role: PackRole): Draft[] {
  const c = i.context ?? {};
  const make: Record<OptionalId, () => Draft | undefined> = {
    notes: () => (c.notes && c.notes.length > 0 ? optional('notes', 0, list('notes recorded by the owner for this slice', c.notes.map(itemCap))) : undefined),
    history: () => {
      if (!c.history || c.history.length === 0) return undefined;
      const attempts = [...c.history].sort((a, b) => a.attempt - b.attempt);
      const one = (a: (typeof attempts)[number], findings: boolean): string => {
        const checks = [...a.checks].sort((x, y) => cmp(x.checkId, y.checkId)).map((k) => `${k.checkId}=${k.state}${k.cause ? `(${k.cause})` : ''}`).join(', ') || 'none recorded';
        const head = `attempt ${a.attempt}: head ${a.head ? a.head.slice(0, 12) : 'none'}; checks: ${checks}; checker: ${a.checker ?? 'not run'}`;
        const fs = [...a.findings].sort((x, y) => sevRank(x.severity) - sevRank(y.severity) || cmp(x.id, y.id));
        return findings && fs.length > 0 ? `${head}\n${fs.map((f) => `  finding ${f.id} [${f.severity}]: ${itemCap(f.summary)}`).join('\n')}` : head;
      };
      return optional('history', 0, list('what was tried before this attempt', attempts.map((a) => one(a, true))), list('earlier attempts (the full text is available by expansion)', attempts.map((a) => one(a, false))));
    },
    dependency_outcomes: () => {
      if (!c.dependencyOutcomes || c.dependencyOutcomes.length === 0) return undefined;
      const deps = [...c.dependencyOutcomes].sort((a, b) => cmp(a.id, b.id));
      const full = deps.map((d) => {
        const paths = sortedStrings(d.changedPaths);
        return `${d.id} (${itemCap(d.title)}): ${d.label}${d.head ? `, head ${d.head.slice(0, 12)}` : ''}${paths.length ? `; changed: ${paths.slice(0, 12).map(itemCap).join(', ')}${paths.length > 12 ? ` and ${paths.length - 12} more` : ''}` : ''}`;
      });
      return optional('dependency_outcomes', 0, list('completed slices this slice depends on', full), list('completed slices this slice depends on', deps.map((d) => `${d.id}: ${d.label}`)));
    },
    files: () => (c.expectedFiles && c.expectedFiles.length > 0 ? optional('files', 0, list('files this slice is expected to touch (a hint from the declared scope, not a limit)', sortedStrings(c.expectedFiles).map(itemCap))) : undefined),
    neighbourhood: () => (c.neighbourhood && c.neighbourhood.text !== '' ? optional('neighbourhood', 0, `${field('source', c.neighbourhood.source)}\nadvisory: this is a static view of nearby code, not a statement of what is true\n${field('text', c.neighbourhood.text)}`) : undefined),
    neighbours: () => {
      const n = c.neighbours;
      if (!n || (n.slices.length === 0 && n.outcome === '' && n.trustBoundaries.length === 0)) return undefined;
      const slices = [...n.slices].sort((a, b) => cmp(a.id, b.id));
      const full = [field('project outcome', n.outcome), list('trust boundaries', n.trustBoundaries), list('neighbouring slices', slices.map((s) => `${s.id} (${s.relation}): ${itemCap(s.title)}`))].join('\n');
      return optional('neighbours', 0, full, list('neighbouring slices', slices.map((s) => `${s.id} (${s.relation})`)));
    },
  };
  const out: Draft[] = [];
  for (const id of OPTIONAL_ORDER[role]) {
    const d = make[id]();
    if (d) out.push({ ...d, rank: out.length + 1 });
  }
  return out;
}

/** Every section this role can have for these inputs, binding first in render order, then optional by rank. */
export function draftsFor(i: PackInputs, role: PackRole): Draft[] {
  const sliceId = i.slice.id;
  const build = new Map<SectionId, () => Draft | undefined>(Object.entries({
    rules: () => rules(role), contract: () => contract(i), requirements: () => requirements(i), scope: () => scope(i), risk: () => risk(i, role),
    checks: () => checks(i), candidate: () => candidate(i), verify: () => verify(), repair: () => repair(i, sliceId),
  }) as Array<[SectionId, () => Draft | undefined]>);
  const binding = BINDING_ORDER[role].flatMap((id) => { const d = build.get(id)!(); return d ? [d] : []; });
  return [...binding, ...optionalDrafts(i, role)];
}
