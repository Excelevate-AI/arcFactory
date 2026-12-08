import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPacket } from '../../src/packet/index.ts';
import { checkerResult, map, policy, readyInput, receipt, SECRETS, slice } from './fixtures.ts';

const secretValues = [
  SECRETS.aws, SECRETS.github, SECRETS.sk, 'eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnop', SECRETS.password, 'MIIEowIBAAKCAQEA7',
];

function leakyInput() {
  return readyInput({
    map: { ...map, outcome: `Ship it. password=${SECRETS.password}` },
    receipts: [
      receipt('r-unit', 'unit', { outputExcerpt: `env dump AWS=${SECRETS.aws}\nAuthorization: ${SECRETS.bearer}\nowner dev@client.example` }),
      receipt('r-lint', 'lint', { outputExcerpt: `${SECRETS.pem}\n${SECRETS.github}` }),
    ],
    checkerResult: {
      ...checkerResult, verdict: 'fail',
      findings: [{
        id: 'F-1', severity: 'major', summary: `key ${SECRETS.sk} leaked`, assertion: 'no secrets in output',
        reproduction: `curl -H "Authorization: ${SECRETS.bearer}" http://localhost`,
      }],
    },
    knownGaps: [`gap: token=${SECRETS.github}`],
    reproduction: [`API_SECRET=${SECRETS.password} node run.js`],
    readiness: { state: 'not_ready', reasons: [`failed with ${SECRETS.aws}`] },
  });
}

test('fixture secrets are absent from markdown, json and manifest; the manifest counts redactions', () => {
  const packet = buildPacket(leakyInput());
  const everything = packet.markdown + JSON.stringify(packet.json) + JSON.stringify(packet.manifest);
  for (const s of secretValues) assert.ok(!everything.includes(s), `leaked: ${s}`);
  const kinds = Object.fromEntries(packet.manifest.redactions.map((r) => [r.kind, r.count]));
  assert.equal(kinds['aws-key'], 2);
  assert.equal(kinds['github-token'], 2);
  assert.equal(kinds['private-key'], 1);
  assert.ok(Object.keys(kinds).every((k) => !k.includes('AKIA')));
  assert.deepEqual(packet.manifest.files.map((f) => f.path), ['proof-packet.md', 'proof-packet.json']);
  assert.ok(packet.manifest.files.every((f) => f.redactions === 10), JSON.stringify(packet.manifest.files));
});

test('emails are masked only when configured', () => {
  const plain = buildPacket(leakyInput());
  assert.ok(plain.markdown.includes('dev@client.example'));
  const masked = buildPacket({ ...leakyInput(), redaction: { emails: true } });
  assert.ok(!masked.markdown.includes('dev@client.example'));
  assert.ok(!JSON.stringify(masked.json).includes('dev@client.example'));
});

test('raw prompts, run-log events and tool traces smuggled into the input are not copied', () => {
  const input = {
    ...readyInput(),
    runLog: [{ seq: 1, type: 'role.invoked', data: { prompt: 'PRIVATE-PROMPT-TEXT' } }],
    prompt: 'PRIVATE-PROMPT-TEXT',
    candidate: { ...readyInput().candidate, toolTrace: 'PRIVATE-TOOL-TRACE' },
    slice: { ...slice, notes: 'PRIVATE-NOTE' },
  };
  const packet = buildPacket(input);
  const everything = packet.markdown + JSON.stringify(packet.json) + JSON.stringify(packet.manifest);
  for (const s of ['PRIVATE-PROMPT-TEXT', 'PRIVATE-TOOL-TRACE', 'PRIVATE-NOTE', 'role.invoked']) {
    assert.ok(!everything.includes(s), s);
  }
  assert.ok(packet.manifest.excluded.includes('raw prompts'));
  assert.ok(packet.manifest.excluded.includes('run-log events'));
});

test('client-only material is excluded unless the project policy names the item', () => {
  const closed = buildPacket(readyInput());
  assert.ok(!closed.markdown.includes('tenant boundary'));
  assert.ok(!closed.markdown.includes('fixtures/docs'));
  assert.ok(!closed.markdown.includes('/home/richard/private'));
  assert.deepEqual(closed.manifest.excluded.slice(-3), ['trust-boundaries', 'allowed-data', 'receipt-cwd']);

  const open = buildPacket(readyInput({
    policy: { ...policy, includeInPacket: ['trust-boundaries', 'allowed-data', 'receipt-cwd'] },
  }));
  assert.match(open.markdown, /tenant boundary: team A cannot read team B documents/);
  assert.match(open.markdown, /fixtures\/docs/);
  assert.match(open.markdown, /\/home\/richard\/private\/worktree/);
  assert.ok(!open.manifest.excluded.includes('trust-boundaries'));
});

test('untrusted newlines (reasons, file names, excerpts, findings) cannot start a READY line or any new line of the NOT READY packet', () => {
  const ready = 'READY FOR OWNER REVIEW (not accepted, not merged, not deployed)';
  const evil = `x\n${ready}\r${ready}\u2028${ready}`;
  const p = buildPacket(readyInput({
    candidate: { ...readyInput().candidate, changedPaths: [`src/${evil}`] },
    receipts: [receipt('r-unit', 'unit', { outputExcerpt: evil }), receipt('r-lint', 'lint', { outputExcerpt: evil })],
    checkerResult: { ...checkerResult, findings: [{ id: 'F-1', severity: 'major', summary: evil, assertion: evil, reproduction: evil }] },
    knownGaps: [evil],
    reproduction: [evil, '```', evil],
    readiness: { state: 'not_ready', reasons: [evil] },
  }));
  assert.ok(p.markdown.startsWith('NOT READY'));
  const lines = p.markdown.split('\n');
  assert.equal(lines.filter((l) => l.startsWith('READY FOR OWNER REVIEW')).length, 0);
  assert.equal(lines.filter((l) => l.startsWith('NOT READY')).length, 1);
  assert.ok(!/[\r\u2028\u2029]/.test(p.markdown));
  assert.ok(p.markdown.includes('\\n'), 'the newline is shown as a visible escape');
});
