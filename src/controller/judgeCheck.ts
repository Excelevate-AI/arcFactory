import { canonicalJson, digestOf, sha256Hex } from '../domain/digest.ts';
import { JUDGE_REASON_CODES, loadSuite, suiteRequirements } from '../judge/index.ts';
import type { JudgeReasonCode, JudgeResult } from '../judge/index.ts';
import { REQUIREMENT_ID } from '../requirements/schema.ts';
import type { Candidate, CheckDefinition, CheckReceipt, JudgeBinding, ReceiptCause } from '../domain/types.ts';
import type { JudgeExpectation } from '../readiness/index.ts';
import { remainingMs } from './invoke.ts';
import type { RunState } from './state.ts';

const CATEGORIES: readonly string[] = ['assertion_failed', 'timeout', 'exit_nonzero'];

/** Fixed sentences per reason. Nothing a provider, a test, the code under test or the room printed is ever copied into a receipt. */
const REASON_TEXT: Record<JudgeReasonCode, string> = {
  suite_not_approved: 'the hidden suite is not approved by the owner',
  suite_changed: 'the hidden suite changed after the owner approved it',
  suite_unreadable: 'the hidden suite could not be read or failed its integrity check',
  secret_scan_blocked: 'the candidate was not copied into the room because the secret scan blocked it',
  snapshot_failed: 'the committed candidate could not be read from git',
  image_unavailable: 'the judge image is not available locally',
  does_not_discriminate: 'the suite does not discriminate: it also passes on an empty workspace',
  control_unfinished: 'a control run did not finish',
  rests_on_exit_codes: 'the suite rests on exit codes alone',
  debugger_opened: 'a debugger was opened inside the room',
  room_error: 'the judge room failed',
  incomplete: 'the judge did not run every hidden test',
  no_verdict: 'the judge produced no verdict',
  invalid_input: 'the judge was given input it refuses',
  provider_unavailable: 'no judge is configured',
  provider_malformed: 'the judge gave an answer that does not match this head, this suite or this image',
};

/** The image the judge runs in, asked once per run. A failure is remembered as the failure, never as an id. */
const imageIds = new WeakMap<RunState, Promise<string>>();
async function imageIdFor(st: RunState, signal?: AbortSignal): Promise<string> {
  const judge = st.deps.judge;
  if (!judge) throw new Error('no judge provider');
  let p = imageIds.get(st);
  if (!p) {
    p = Promise.resolve().then(() => judge.imageId(signal ? { signal } : undefined));
    imageIds.set(st, p);
    p.catch(() => imageIds.delete(st)); // a later check may retry
  }
  return p;
}

/**
 * What readiness needs to accept a judge pass: for every judge check of the policy whose suite is approved, the approved digest and the judge image
 * id. A check with no approved suite, no provider or no answer about the image has no entry, so a pass receipt for it never counts.
 */
export async function judgeBindingsFor(st: RunState): Promise<Record<string, JudgeExpectation>> {
  const out: Record<string, JudgeExpectation> = {};
  for (const def of st.deps.policy.checks) {
    if (def.kind !== 'judge' || !def.judge) continue;
    const ev = st.deps.judgeSuites?.[def.judge.suiteId];
    if (ev?.state !== 'approved' || !st.deps.judge) continue;
    try { out[def.id] = { suiteDigest: ev.digest, imageId: await imageIdFor(st) }; } catch { /* no image id: no binding */ }
  }
  return out;
}

function receipt(st: RunState, def: CheckDefinition, candidate: Candidate, startedAt: Date, durationMs: number, binding: JudgeBinding, cause: ReceiptCause | undefined, text: string): CheckReceipt {
  const state = binding.verdict === 'pass' ? 'pass' : binding.verdict === 'fail' ? 'fail' : 'blocked';
  const body = canonicalJson({ head: candidate.head, binding });
  return {
    id: `rcpt-${sha256Hex([st.runId, def.id, candidate.head, startedAt.toISOString(), body].join('\u0000')).slice(0, 16)}`,
    checkId: def.id, definitionDigest: digestOf(def), candidateHead: candidate.head,
    // The room is built from the committed head itself (git objects, never the maker's worktree), so the materialized head is the candidate head.
    materializedHead: candidate.head,
    state, ...(cause ? { cause } : {}), exitCode: null, durationMs: Math.max(0, Math.round(durationMs)),
    environment: { platform: `judge:${st.deps.judge?.name ?? 'none'}`, node: 'n/a', cwd: '' },
    startedAt: startedAt.toISOString(), outputDigest: sha256Hex(body), outputExcerpt: text,
    judge: binding,
  };
}

function couldNot(st: RunState, def: CheckDefinition, candidate: Candidate, startedAt: Date, code: JudgeReasonCode, ids: { suiteDigest: string; imageId: string; requirements: string[] }): CheckReceipt {
  const binding: JudgeBinding = { suiteId: def.judge?.suiteId ?? '', suiteDigest: ids.suiteDigest, imageId: ids.imageId, verdict: 'could_not_check', reasonCode: code, requirements: ids.requirements, unmet: [] };
  const cause: ReceiptCause = code === 'suite_not_approved' || code === 'suite_changed' ? 'judge_suite_not_approved' : 'judge_could_not_check';
  const ms = Math.max(0, st.deps.clock.now().getTime() - startedAt.getTime());
  return receipt(st, def, candidate, startedAt, ms, binding, cause,
    `judge: could not check (${code}): ${REASON_TEXT[code]}. Not a pass.${ids.requirements.length > 0 ? ` Requirements it would judge: ${ids.requirements.join(', ')}.` : ''}`);
}

/**
 * The judge check: hidden tests the maker never sees, run against exactly the committed candidate head in an offline room, by a provider the controller does not trust.
 * A pass needs the owner's approval of this exact suite content (re-verified here, from disk, against the approved digest), a provider answer naming this head,
 * this suite and the image id it reports, and every requirement label. Anything else is `blocked` with a fixed reason code: `could_not_check` is never a pass.
 */
export async function judgeReceipt(st: RunState, def: CheckDefinition, candidate: Candidate): Promise<CheckReceipt> {
  const startedAt = st.deps.clock.now();
  const suiteId = def.judge?.suiteId ?? '';
  const none = { suiteDigest: '', imageId: '', requirements: [] as string[] };
  const evidence = st.deps.judgeSuites?.[suiteId];
  if (!evidence || evidence.state !== 'approved') {
    const digest = evidence && evidence.state !== 'unreadable' ? evidence.digest : '';
    const requirements = evidence && evidence.state !== 'unreadable' ? evidence.requirements : [];
    return couldNot(st, def, candidate, startedAt, evidence?.state === 'unreadable' ? 'suite_unreadable' : evidence?.state === 'stale' ? 'suite_changed' : 'suite_not_approved', { ...none, suiteDigest: digest, requirements });
  }
  const approvedDigest = evidence.digest;
  const loaded = loadSuite(st.deps.stateDir, suiteId);
  if (!loaded.ok) return couldNot(st, def, candidate, startedAt, 'suite_unreadable', { ...none, suiteDigest: approvedDigest, requirements: evidence.requirements });
  const suite = loaded.value;
  const requirements = suiteRequirements(suite);
  if (suite.manifest.digest !== approvedDigest) return couldNot(st, def, candidate, startedAt, 'suite_changed', { ...none, suiteDigest: suite.manifest.digest, requirements });
  const provider = st.deps.judge;
  if (!provider) return couldNot(st, def, candidate, startedAt, 'provider_unavailable', { ...none, suiteDigest: approvedDigest, requirements });

  // A provider that never answers must not hang the run: the deadline is the check's own timeout or the slice's remaining wall clock, whichever is shorter.
  const ms = Math.min(def.timeoutMs, remainingMs(st));
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>((resolve) => { timer = setTimeout(() => { abort.abort(); resolve('expired'); }, ms); timer.unref(); });
  let imageId: string;
  let raw: unknown;
  try {
    const image = await Promise.race([imageIdFor(st, abort.signal), expired]);
    if (image === 'expired') return couldNot(st, def, candidate, startedAt, 'provider_unavailable', { ...none, suiteDigest: approvedDigest, requirements });
    imageId = image;
  } catch {
    clearTimeout(timer);
    return couldNot(st, def, candidate, startedAt, 'image_unavailable', { ...none, suiteDigest: approvedDigest, requirements });
  }
  try {
    raw = await Promise.race([
      Promise.resolve().then(() => provider.judge(candidate.head, suite, { repoRoot: st.deps.repoRoot, approvedSuiteDigest: approvedDigest, signal: abort.signal, timeoutMs: ms })),
      expired,
    ]);
  } catch { raw = undefined; } finally { clearTimeout(timer); }
  const ids = { suiteDigest: approvedDigest, imageId, requirements };
  if (raw === 'expired') return couldNot(st, def, candidate, startedAt, 'provider_unavailable', ids);

  // The answer is untrusted until it is shown to be about this head, this suite and this image, with a verdict and reason from the fixed vocabulary.
  const r = raw as Partial<JudgeResult> | undefined;
  const sameRequirements = Array.isArray(r?.requirements) && r.requirements.length === requirements.length && [...r.requirements].sort().every((x, i) => x === requirements[i]);
  const wellFormed = !!r && typeof r === 'object' && r.candidateHead === candidate.head && r.suiteDigest === approvedDigest && r.imageId === imageId && sameRequirements
    && (r.verdict === 'pass' || r.verdict === 'fail' || r.verdict === 'could_not_check')
    && (r.verdict === 'could_not_check' ? typeof r.reasonCode === 'string' && (JUDGE_REASON_CODES as readonly string[]).includes(r.reasonCode) : r.reasonCode === null || r.reasonCode === undefined);
  if (!wellFormed || !r) return couldNot(st, def, candidate, startedAt, 'provider_malformed', ids);
  const duration = typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) ? r.durationMs : st.deps.clock.now().getTime() - startedAt.getTime();

  if (r.verdict === 'could_not_check') return couldNot(st, def, candidate, startedAt, r.reasonCode as JudgeReasonCode, ids);
  if (r.verdict === 'pass') {
    const binding: JudgeBinding = { suiteId, ...ids, verdict: 'pass', reasonCode: null, unmet: [] };
    return receipt(st, def, candidate, startedAt, duration, binding, undefined, `judge: pass. Hidden suite ${approvedDigest.slice(0, 12)} judged ${requirements.join(', ')} on this head in an offline room. It shows the hidden tests passed, not that the requirements are met beyond them.`);
  }
  const unmet = (Array.isArray(r.unmet) ? r.unmet : []).filter((u) => typeof u?.requirementId === 'string' && REQUIREMENT_ID.test(u.requirementId) && requirements.includes(u.requirementId) && CATEGORIES.includes(u.failureCategory))
    .map((u) => ({ requirementId: u.requirementId, failureCategory: u.failureCategory as string }));
  const binding: JudgeBinding = { suiteId, ...ids, verdict: 'fail', reasonCode: null, unmet };
  const detail = unmet.length > 0 ? ` Not met: ${unmet.map((u) => `${u.requirementId} (${u.failureCategory})`).join(', ')}.` : '';
  return receipt(st, def, candidate, startedAt, duration, binding, 'judge_fail', `judge: fail. At least one hidden test did not pass.${detail} The tests are not shown.`);
}
