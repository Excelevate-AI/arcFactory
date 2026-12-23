import type { Job, Size, Role, Stage, CheckerFinding, ReviewEntry } from '../domain/types.ts';
import type { Result } from '../domain/result.ts';
import { COMMIT_ID_SOURCE, isCommitId } from '../domain/commit.ts';

export const SCHEMA_VERSION = 1 as const;

export interface BridgePolicy { allowRepoLog: boolean; allowPush: boolean; allowPr: boolean }

export interface Invocation {
  schemaVersion: 1;
  invocationId: string;
  job: Job;
  size: Size;
  briefRef: { path: string; digest: string };
  role: Role;
  stage: Stage;
  allowedTools: string[];
  allowedPaths: string[];
  inputRevision: string;      // git sha or plan revision
  policy: BridgePolicy;
  pinnedArcstackVersion: string;
}

export interface BridgeArtifact { kind: string; path: string; digest: string }

export interface BridgeResult {
  schemaVersion: 1;
  invocationId: string;
  arcstackVersion: string;
  role: Role;
  stage: Stage;
  inputRevision: string;      // echo of the invocation
  status: 'ok' | 'fail' | 'blocked';
  blockedReason?: string;
  artifacts: BridgeArtifact[];
  candidateHead?: string;     // maker only
  contextId: string;
  findings?: CheckerFinding[]; // checker only
  /**
   * checker only, optional (N7). Per flagged path, a finding or a "reviewed, no issue" entry quoting exact lines of the candidate's diff,
   * and the report of the synthetic review canary. The controller requires it only for a guard-flagged candidate and verifies every
   * excerpt itself. Additive and optional, so `schemaVersion` stays 1 (ADR-002: extend compatibly): a result without it stays valid.
   */
  reviewEvidence?: ReviewEntry[];
  route?: { job: Job; size: Size }; // planner only (AF-004): arcStack's route and size for the goal
  /**
   * maker only, optional, and only with `status: 'blocked'` (plan item 5): the maker needs a human decision, with two to four concrete options.
   * The controller queues it as a waiting decision; the owner answers with `arcfactory answer`. Additive and optional, so `schemaVersion` stays 1.
   */
  decision?: BridgeDecision;
  /**
   * Optional (plan item 9): what the role's model calls cost. The rooms launcher writes it from the credential proxy's meter
   * (`source: 'proxy'`, overwriting anything the room printed). A runner that reports its own number says `source: 'runner'`,
   * which the controller records as the runner's claim, not a measurement. Additive, so `schemaVersion` stays 1.
   */
  usage?: BridgeUsage;
}

export interface BridgeUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  source: 'proxy' | 'runner';
  /** Set when the meter knows it undercounts: a call may have been billed but could not be metered. The controller treats the spend as unmeasured. */
  incomplete?: boolean;
}

export interface BridgeDecision { question: string; options: string[] }
/** Bounds on a maker's decision request: a question is a sentence and an option is a short phrase. */
export const DECISION_LIMITS = { question: 500, option: 200, minOptions: 2, maxOptions: 4 } as const;

export const JOBS = ['build', 'fix', 'restructure', 'improve', 'understand', 'review', 'decide', 'document', 'tune', 'resume', 'ship'];
export const SIZES = ['spike', 'feature', 'product'];
export const ROLES = ['planner', 'explorer', 'maker', 'checker'];
export const STAGES = ['discover', 'align', 'define', 'design', 'build', 'verify', 'review', 'ship', 'learn'];
export const STATUSES = ['ok', 'fail', 'blocked'];
export const SEVERITIES = ['blocker', 'major', 'minor'];
export const DISPOSITIONS = ['finding', 'no_issue'];
/** Bounds on a checker's review evidence: a result is a message, not a place to park a file. */
export const REVIEW_LIMITS = { entries: 1000, excerptLines: 200, lineChars: 4000 } as const;

type Obj = Record<string, unknown>;

function isObj(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** Collects every error instead of stopping at the first. */
class Checker {
  readonly errors: string[] = [];

  /** Returns the object if `x` is one; reports unknown keys against `allowed`. */
  object(x: unknown, path: string, allowed: readonly string[]): Obj | undefined {
    if (!isObj(x)) { this.errors.push(`${path || 'value'}: must be an object`); return undefined; }
    for (const k of Object.keys(x)) {
      if (!allowed.includes(k)) this.errors.push(`${join(path, k)}: unknown field`);
    }
    return x;
  }

  str(o: Obj, key: string, path: string, required = true): string | undefined {
    const v = o[key];
    if (v === undefined) { if (required) this.errors.push(`${join(path, key)}: required`); return undefined; }
    if (typeof v !== 'string' || v.length === 0) { this.errors.push(`${join(path, key)}: must be a non-empty string`); return undefined; }
    return v;
  }

  oneOf(o: Obj, key: string, path: string, values: readonly string[], required = true): string | undefined {
    const v = o[key];
    if (v === undefined) { if (required) this.errors.push(`${join(path, key)}: required`); return undefined; }
    if (typeof v !== 'string' || !values.includes(v)) {
      this.errors.push(`${join(path, key)}: must be one of ${values.join('|')}`);
      return undefined;
    }
    return v;
  }

  strArray(o: Obj, key: string, path: string, required = true): string[] | undefined {
    const v = o[key];
    if (v === undefined) { if (required) this.errors.push(`${join(path, key)}: required`); return undefined; }
    if (!Array.isArray(v) || v.some((e) => typeof e !== 'string')) {
      this.errors.push(`${join(path, key)}: must be an array of strings`);
      return undefined;
    }
    return v as string[];
  }

  version(o: Obj): void {
    if (o['schemaVersion'] !== SCHEMA_VERSION) {
      this.errors.push(`schemaVersion: unsupported (expected ${SCHEMA_VERSION}, got ${JSON.stringify(o['schemaVersion'])})`);
    }
  }
}

function join(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

const INVOCATION_KEYS = [
  'schemaVersion', 'invocationId', 'job', 'size', 'briefRef', 'role', 'stage',
  'allowedTools', 'allowedPaths', 'inputRevision', 'policy', 'pinnedArcstackVersion',
];
const POLICY_KEYS = ['allowRepoLog', 'allowPush', 'allowPr'] as const;

export function validateInvocation(x: unknown): Result<Invocation> {
  const c = new Checker();
  const o = c.object(x, '', INVOCATION_KEYS);
  if (!o) return { ok: false, errors: c.errors };
  c.version(o);
  c.str(o, 'invocationId', '');
  c.oneOf(o, 'job', '', JOBS);
  c.oneOf(o, 'size', '', SIZES);
  c.oneOf(o, 'role', '', ROLES);
  c.oneOf(o, 'stage', '', STAGES);
  c.strArray(o, 'allowedTools', '');
  c.strArray(o, 'allowedPaths', '');
  c.str(o, 'inputRevision', '');
  c.str(o, 'pinnedArcstackVersion', '');

  let briefRef: Invocation['briefRef'] | undefined;
  if (o['briefRef'] === undefined) c.errors.push('briefRef: required');
  else {
    const b = c.object(o['briefRef'], 'briefRef', ['path', 'digest']);
    if (b) {
      const path = c.str(b, 'path', 'briefRef');
      const digest = c.str(b, 'digest', 'briefRef');
      if (path !== undefined && digest !== undefined) briefRef = { path, digest };
    }
  }

  const policy: BridgePolicy = { allowRepoLog: false, allowPush: false, allowPr: false };
  if (o['policy'] !== undefined) {
    const p = c.object(o['policy'], 'policy', POLICY_KEYS);
    if (p) {
      for (const k of POLICY_KEYS) {
        const v = p[k];
        if (v === undefined) continue;
        if (typeof v !== 'boolean') c.errors.push(`policy.${k}: must be a boolean`);
        else policy[k] = v;
      }
    }
  }

  if (c.errors.length > 0) return { ok: false, errors: c.errors };
  return { ok: true, value: { ...(o as unknown as Invocation), briefRef: briefRef!, policy } };
}

const RESULT_KEYS = [
  'schemaVersion', 'invocationId', 'arcstackVersion', 'role', 'stage', 'inputRevision', 'status',
  'blockedReason', 'artifacts', 'candidateHead', 'contextId', 'findings', 'route', 'reviewEvidence', 'decision', 'usage',
];
const USAGE_KEYS = ['requests', 'inputTokens', 'outputTokens', 'estimatedUsd', 'source', 'incomplete'];
const DECISION_KEYS = ['question', 'options'];
const FINDING_KEYS = ['id', 'severity', 'summary', 'assertion', 'reproduction', 'acceptanceId'];
const REVIEW_ENTRY_KEYS = ['path', 'disposition', 'excerpt', 'note'];

export function validateBridgeResult(x: unknown): Result<BridgeResult> {
  const c = new Checker();
  const o = c.object(x, '', RESULT_KEYS);
  if (!o) return { ok: false, errors: c.errors };
  c.version(o);
  c.str(o, 'invocationId', '');
  c.str(o, 'arcstackVersion', '');
  const role = c.oneOf(o, 'role', '', ROLES);
  c.oneOf(o, 'stage', '', STAGES);
  c.str(o, 'inputRevision', '');
  const status = c.oneOf(o, 'status', '', STATUSES);
  c.str(o, 'contextId', '');

  if (status === 'blocked') c.str(o, 'blockedReason', '');
  else c.str(o, 'blockedReason', '', false);

  if (o['artifacts'] === undefined) c.errors.push('artifacts: required');
  else if (!Array.isArray(o['artifacts'])) c.errors.push('artifacts: must be an array');
  else {
    o['artifacts'].forEach((a, i) => {
      const p = `artifacts[${i}]`;
      const ao = c.object(a, p, ['kind', 'path', 'digest']);
      if (ao) { c.str(ao, 'kind', p); c.str(ao, 'path', p); c.str(ao, 'digest', p); }
    });
  }

  const head = o['candidateHead'];
  if (role === 'maker') {
    if (head === undefined) { if (status !== 'blocked') c.errors.push('candidateHead: required for a maker result'); }
    else if (typeof head !== 'string' || !isCommitId(head)) c.errors.push('candidateHead: must be a full git commit id (40 or 64 lowercase hex)');
  } else if (head !== undefined) c.errors.push('candidateHead: only a maker result may carry one');

  const route = o['route'];
  if (route !== undefined) {
    if (role !== undefined && role !== 'planner') c.errors.push('route: only a planner result may carry one');
    else {
      const ro = c.object(route, 'route', ['job', 'size']);
      if (ro) { c.oneOf(ro, 'job', 'route', JOBS); c.oneOf(ro, 'size', 'route', SIZES); }
    }
  }

  const findings = o['findings'];
  if (findings !== undefined) {
    if (role !== undefined && role !== 'checker') c.errors.push('findings: only a checker result may carry them');
    else if (!Array.isArray(findings)) c.errors.push('findings: must be an array');
    else {
      findings.forEach((f, i) => {
        const p = `findings[${i}]`;
        const fo = c.object(f, p, FINDING_KEYS);
        if (!fo) return;
        c.str(fo, 'id', p);
        c.oneOf(fo, 'severity', p, SEVERITIES);
        c.str(fo, 'summary', p);
        c.str(fo, 'assertion', p);
        c.str(fo, 'reproduction', p);
        c.str(fo, 'acceptanceId', p, false);
      });
    }
  }

  const decision = o['decision'];
  if (decision !== undefined) {
    if (role !== undefined && role !== 'maker') c.errors.push('decision: only a maker result may carry one');
    else if (status !== undefined && status !== 'blocked') c.errors.push('decision: only a blocked result may ask for one');
    else {
      const d = c.object(decision, 'decision', DECISION_KEYS);
      if (d) {
        const q = c.str(d, 'question', 'decision');
        if (q !== undefined && q.length > DECISION_LIMITS.question) c.errors.push(`decision.question: at most ${DECISION_LIMITS.question} characters`);
        const opts = d['options'];
        if (!Array.isArray(opts) || opts.length < DECISION_LIMITS.minOptions || opts.length > DECISION_LIMITS.maxOptions) c.errors.push(`decision.options: ${DECISION_LIMITS.minOptions} to ${DECISION_LIMITS.maxOptions} options`);
        else if (opts.some((x) => typeof x !== 'string' || x.trim() === '' || x.length > DECISION_LIMITS.option)) c.errors.push(`decision.options: each a non-empty string of at most ${DECISION_LIMITS.option} characters`);
        else if (new Set(opts.map((x: string) => x.trim().toLowerCase())).size !== opts.length) c.errors.push('decision.options: must differ from each other');
      }
    }
  }

  const usage = o['usage'];
  if (usage !== undefined) {
    const u = c.object(usage, 'usage', USAGE_KEYS);
    if (u) {
      for (const k of ['requests', 'inputTokens', 'outputTokens', 'estimatedUsd']) {
        const n = u[k];
        if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) c.errors.push(`usage.${k}: must be a non-negative number`);
      }
      if (u['source'] !== 'proxy' && u['source'] !== 'runner') c.errors.push('usage.source: must be "proxy" or "runner"');
      if (u['incomplete'] !== undefined && typeof u['incomplete'] !== 'boolean') c.errors.push('usage.incomplete: must be true or false');
    }
  }

  const evidence = o['reviewEvidence'];
  if (evidence !== undefined) {
    if (role !== undefined && role !== 'checker') c.errors.push('reviewEvidence: only a checker result may carry it');
    else if (!Array.isArray(evidence)) c.errors.push('reviewEvidence: must be an array');
    else if (evidence.length > REVIEW_LIMITS.entries) c.errors.push(`reviewEvidence: at most ${REVIEW_LIMITS.entries} entries`);
    else {
      evidence.forEach((e, i) => {
        const p = `reviewEvidence[${i}]`;
        const eo = c.object(e, p, REVIEW_ENTRY_KEYS);
        if (!eo) return;
        c.str(eo, 'path', p);
        c.oneOf(eo, 'disposition', p, DISPOSITIONS);
        c.str(eo, 'note', p, false);
        const ex = eo['excerpt'];
        if (ex === undefined) c.errors.push(`${p}.excerpt: required`);
        else if (!Array.isArray(ex) || ex.length === 0 || ex.some((l) => typeof l !== 'string')) c.errors.push(`${p}.excerpt: must be a non-empty array of strings`);
        else if (ex.length > REVIEW_LIMITS.excerptLines || ex.some((l: string) => l.length > REVIEW_LIMITS.lineChars)) {
          c.errors.push(`${p}.excerpt: at most ${REVIEW_LIMITS.excerptLines} lines of ${REVIEW_LIMITS.lineChars} characters`);
        }
      });
    }
  }

  if (c.errors.length > 0) return { ok: false, errors: c.errors };
  return { ok: true, value: o as unknown as BridgeResult };
}

/**
 * A JSON Schema (draft 2020-12 subset) for the result `role` must return, generated from the same field lists and
 * enums `validateBridgeResult` enforces, so a prompt that quotes it cannot drift from the validator. The schema is a
 * request to the model, never the check: `validateBridgeResult` still decides.
 */
export function bridgeResultJsonSchema(role: Role): Record<string, unknown> {
  const str = { type: 'string', minLength: 1 };
  const properties: Record<string, unknown> = {
    schemaVersion: { const: SCHEMA_VERSION },
    invocationId: str,
    arcstackVersion: str,
    role: { const: role },
    stage: { enum: [...STAGES] },
    inputRevision: str,
    status: { enum: [...STATUSES] },
    blockedReason: str,
    artifacts: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['kind', 'path', 'digest'],
        properties: { kind: str, path: str, digest: str },
      },
    },
    contextId: str,
  };
  const required = ['schemaVersion', 'invocationId', 'arcstackVersion', 'role', 'stage', 'inputRevision', 'status', 'artifacts', 'contextId'];
  if (role === 'maker') {
    properties['candidateHead'] = { type: 'string', pattern: `^${COMMIT_ID_SOURCE}$` };
    properties['decision'] = {
      type: 'object', additionalProperties: false, required: ['question', 'options'],
      description: 'Only with status "blocked": a question for the owner with concrete options.',
      properties: {
        question: { type: 'string', minLength: 1, maxLength: DECISION_LIMITS.question },
        options: { type: 'array', minItems: DECISION_LIMITS.minOptions, maxItems: DECISION_LIMITS.maxOptions, items: { type: 'string', minLength: 1, maxLength: DECISION_LIMITS.option } },
      },
    };
  }
  if (role === 'planner') {
    properties['route'] = {
      type: 'object', additionalProperties: false, required: ['job', 'size'],
      properties: { job: { enum: [...JOBS] }, size: { enum: [...SIZES] } },
    };
  }
  if (role === 'checker') {
    properties['findings'] = {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'severity', 'summary', 'assertion', 'reproduction'],
        properties: {
          id: str, severity: { enum: [...SEVERITIES] }, summary: str, assertion: str, reproduction: str, acceptanceId: str,
        },
      },
    };
    properties['reviewEvidence'] = {
      type: 'array', maxItems: REVIEW_LIMITS.entries,
      items: {
        type: 'object', additionalProperties: false, required: ['path', 'disposition', 'excerpt'],
        properties: {
          path: str, disposition: { enum: [...DISPOSITIONS] }, note: str,
          excerpt: { type: 'array', minItems: 1, maxItems: REVIEW_LIMITS.excerptLines, items: { type: 'string', maxLength: REVIEW_LIMITS.lineChars } },
        },
      },
    };
  }
  // The validator wants a blockedReason exactly when blocked, and a maker's candidateHead unless it is blocked.
  const allOf: unknown[] = [{ if: { properties: { status: { const: 'blocked' } } }, then: { required: ['blockedReason'] } }];
  if (role === 'maker') allOf.push({ if: { properties: { status: { enum: ['ok', 'fail'] } } }, then: { required: ['candidateHead'] } });
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false, required, properties, allOf };
}
