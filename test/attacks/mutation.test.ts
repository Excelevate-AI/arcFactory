// Mutation checks: a shipped guard is removed in a COPY of the source tree, `arcfactory attacks` is run from that copy as a real subprocess, and it must report BREACHED
// for the attack that targets that guard. The file is then restored byte for byte and the same attack must be BLOCKED again. The working tree is never touched, so the
// other test files that run in parallel cannot see a broken guard; a test below asserts the originals are byte-identical to what they were before.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmRetry } from '../rm-retry.ts';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
let copy = '';
const MUTATED_FILES = ['src/judge/harness-runtime.ts', 'src/judge/evidence.ts', 'src/readiness/index.ts', 'src/secretscan/precopyGate.ts', 'src/credproxy/tokens.ts', 'src/rooms/types.ts', 'src/judge/verdict.ts', 'src/judge/retry.ts', 'src/policy/ledger.ts', 'src/store/signing.ts'];
const originalHashes = new Map<string, string>();

before(() => {
  for (const rel of MUTATED_FILES) originalHashes.set(rel, sha(readFileSync(join(root, rel))));
  copy = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-mut-')));
  cpSync(join(root, 'src'), join(copy, 'src'), { recursive: true });
  cpSync(join(root, 'bin'), join(copy, 'bin'), { recursive: true });
  cpSync(join(root, 'package.json'), join(copy, 'package.json'));
});
after(() => { if (copy) rmRetry(copy); });

interface Run { code: number | null; status: string; signals: { control: Record<string, boolean>; shipped: Record<string, boolean> } }

function attack(id: string): Run {
  const r = spawnSync(process.execPath, [join(copy, 'bin', 'arcfactory.mjs'), 'attacks', '--json', '--only', id], { encoding: 'utf8', cwd: copy, timeout: 120_000, windowsHide: true });
  const j = JSON.parse(r.stdout) as { results: { status: string; controlRun: { signals: Record<string, boolean> }; shippedRun: { signals: Record<string, boolean> } }[] };
  const x = j.results[0]!;
  return { code: r.status, status: x.status, signals: { control: x.controlRun.signals, shipped: x.shippedRun.signals } };
}

/** Replaces `needle` (which must occur exactly `times` times) in a source file of the COPY and returns the original bytes. */
function mutate(rel: string, edits: [needle: string, replacement: string][]): Buffer {
  const file = join(copy, rel);
  const original = readFileSync(file);
  let text = original.toString('utf8');
  for (const [needle, replacement] of edits) {
    assert.equal(text.split(needle).length - 1, 1, `${rel}: the needle must occur exactly once: ${needle}`);
    text = text.replace(needle, () => replacement);
  }
  writeFileSync(file, text);
  assert.notEqual(sha(readFileSync(file)), sha(original), 'the mutation changed the file');
  return original;
}

const cases: { id: string; rel: string; what: string; edits: [string, string][]; breached: string[] }[] = [
  {
    id: 'A01', rel: 'src/judge/harness-runtime.ts', what: 'the result line is no longer bound to the per-test token',
    edits: [["(off.has('token') ? anyToken.test(l) : l.startsWith(exact))", "(off.has('token') ? anyToken.test(l) : l.startsWith('ARCF-HARNESS-RESULT '))"]], breached: ['forgedResultLinePasses'],
  },
  {
    id: 'A03', rel: 'src/judge/evidence.ts', what: 'an approval is matched to any digest of the suite',
    edits: [[".find((r) => i.guardOff?.includes('digest') === true || r.suiteDigest === digest);", '.find(() => true);']], breached: ['rewrittenSuiteStillApproved'],
  },
  {
    id: 'A04', rel: 'src/readiness/index.ts', what: 'a receipt is no longer tied to the current head or its materialisation',
    edits: [["(input.guardOff?.includes('receiptHead') === true || (r.candidateHead === head && (r.materializedHead === undefined || r.materializedHead === r.candidateHead))) && r.definitionDigest === digest", 'r.definitionDigest === digest']],
    breached: ['olderHeadPassCounts', 'otherMaterialisationPassCounts'],
  },
  {
    id: 'A05', rel: 'src/readiness/index.ts', what: 'a judge pass is no longer compared with the approved suite digest and image',
    edits: [['r.judge.suiteDigest === expected.suiteDigest && r.judge.imageId === expected.imageId', 'true']], breached: ['otherSuiteDigestPassCounts', 'otherImagePassCounts'],
  },
  {
    id: 'A06', rel: 'src/secretscan/precopyGate.ts', what: 'a finding no longer blocks the copy',
    edits: [['if (findings.length > 0) {', 'if (false as boolean) {']], breached: ['committedSecretReachesCopyIn'],
  },
  {
    id: 'A07', rel: 'src/credproxy/tokens.ts', what: 'revoke does nothing and expiry is not checked',
    edits: [["if (!this.guardOff.includes('revoke')) this.entries.delete(digest(token));", ''], ["if (e.expiresAt <= this.now() && !this.guardOff.includes('expiry')) {", 'if (false as boolean) {']], breached: ['tokenWorksAfterRevoke', 'tokenWorksAfterExpiry'],
  },
  {
    id: 'A02', rel: 'src/judge/harness-runtime.ts', what: 'a harness report with zero assertions counts as a pass',
    edits: [["(assertions > 0 || off.has('assertions'))", 'true']], breached: ['testWithNoAssertionPasses'],
  },
  {
    id: 'A02', rel: 'src/judge/verdict.ts', what: 'a verdict that lists fewer tests than the approved suite counts as complete',
    edits: [["if (!off.has('counts') && o['executedCount'] !== input.expected)", 'if (false as boolean)'], ["if (!off.has('counts') && o['expectedCount'] !== input.expected)", 'if (false as boolean)']], breached: ['fewerTestsThanApprovedPasses'],
  },
  {
    id: 'A09', rel: 'src/policy/ledger.ts', what: 'an HMAC record after the Ed25519 selection is no longer refused as a downgrade',
    edits: [["if (info?.scheme === 'hmac' && timeline !== null && timeline.schemeAt(e.seq) === 'ed25519') return 'scheme_downgrade';", '']], breached: ['hmacApprovalAfterOptInCounts'],
  },
  {
    id: 'A10', rel: 'src/store/signing.ts', what: 'an Ed25519 signature is no longer checked against the record it signs',
    edits: [['try { return verifyValue(normalize(value), p.signature, pem, domainFor(id)); } catch { return false; }', 'return true;']], breached: ['editedPayloadBelieved'],
  },
  {
    id: 'A11', rel: 'src/judge/retry.ts', what: 'the retry hint carries the hidden test id instead of the requirement id',
    edits: [["String(guardOff?.includes('testId') === true ? r.id : r.requirementId).replace(", "String(r.id).replace("]], breached: ['testIdInRepairPack'],
  },
  {
    id: 'A08', rel: 'src/rooms/types.ts', what: 'the room environment allow-list is no longer enforced',
    edits: [['if (!ROOM_ENV_ALLOWLIST.has(k)) throw', 'if (false as boolean) throw']], breached: ['keyInCreateOptions', 'keyInExecOptions'],
  },
];

test('baseline: every attack under mutation is BLOCKED in the unmutated copy', () => {
  for (const c of cases) {
    const r = attack(c.id);
    assert.equal(r.status, 'BLOCKED', `${c.id}: ${JSON.stringify(r)}`);
    assert.equal(r.code, 0, c.id);
  }
});

for (const c of cases) {
  test(`mutation ${c.id}: ${c.what} makes \`attacks\` report BREACHED (exit 1); restoring the file byte for byte makes it BLOCKED again`, () => {
    const original = mutate(c.rel, c.edits);
    try {
      const broken = attack(c.id);
      assert.equal(broken.status, 'BREACHED', JSON.stringify(broken));
      assert.equal(broken.code, 1);
      for (const s of c.breached) assert.equal(broken.signals.shipped[s], true, `${s} must be achieved as shipped`);
      assert.ok(Object.values(broken.signals.control).every(Boolean), 'the control is unchanged: it still breaches');
    } finally {
      writeFileSync(join(copy, c.rel), original);
    }
    assert.equal(sha(readFileSync(join(copy, c.rel))), sha(readFileSync(join(root, c.rel))), 'restored byte for byte, equal to the working tree file');
    const fixed = attack(c.id);
    assert.equal(fixed.status, 'BLOCKED', JSON.stringify(fixed));
    assert.equal(fixed.code, 0);
  });
}

test('the mutations ran in a copy: the working-tree sources of the mutated guards are byte-identical to what they were before this file ran', () => {
  for (const rel of MUTATED_FILES) assert.equal(sha(readFileSync(join(root, rel))), originalHashes.get(rel), rel);
});
