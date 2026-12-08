import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness, mapJson, recipeJson, stateDirFor } from './helpers.ts';
import type { Harness } from './helpers.ts';
import { MAX_SNAG_CHARS, MAX_SNAG_FILE_BYTES } from '../../src/snag/index.ts';

const snagFile = (h: Harness): string => join(h.stateRoot, 'arcfactory', 'snags.jsonl');
const lines = (h: Harness): unknown[] => readFileSync(snagFile(h), 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as unknown);
const NOTHING_SENT = { runnerFactory: 0, runnerRun: 0, fetch: 0 };

test('snag records one redacted line on this machine, with no recipe and outside any run state', async () => {
  const h = makeHarness({ key: false });
  try {
    const token = `ghp_${'q1W2e3R4t5Y6u7I8o9P0'.repeat(2)}`;
    const r = await h.run('snag', `enroll said refusing but ${token} was in /home/alice/repo and mail bob@example.com`, '--command', 'enroll');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Recorded a snag on this machine only/);
    assert.match(r.out, /Nothing was sent anywhere/);
    const [rec] = lines(h) as Array<Record<string, unknown>>;
    assert.equal(lines(h).length, 1);
    assert.equal(rec!['format'], 1);
    assert.equal(rec!['command'], 'enroll');
    assert.ok(Number(rec!['redactions']) >= 3);
    const raw = readFileSync(snagFile(h), 'utf8');
    for (const secret of [token, 'bob@example.com', 'alice']) assert.ok(!raw.includes(secret) && !r.out.includes(secret), `${secret} leaked`);
    assert.match(String(rec!['text']), /~\/repo/);
    assert.deepEqual(h.calls, NOTHING_SENT);
    // no private run state, no approval key and no recipe were created or needed
    assert.equal(existsSync(join(h.stateRoot, 'arcfactory', 'projects')), false);
    assert.equal(existsSync(join(h.repo.root, '.arcfactory')), false);
    assert.deepEqual(readdirSync(join(h.stateRoot, 'arcfactory')), ['snags.jsonl']);
  } finally { h.cleanup(); }
});

test('a snag cannot alter run state: the run log, the approval key and the key record are byte-for-byte unchanged', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    h.write('docs/arcfactory/map.json', mapJson());
    const dir = stateDirFor(h);
    const keyDir = join(h.stateRoot, 'arcfactory');
    const snapshot = (): string => JSON.stringify((readdirSync(dir, { recursive: true }) as string[]).sort().map((f) => [f, lstatSync(join(dir, f)).isFile() ? readFileSync(join(dir, f), 'base64') : 'dir'].join(':')));
    const before = snapshot();
    const keyFilesBefore = JSON.stringify(readdirSync(keyDir, { recursive: true }).sort());
    assert.equal((await h.run('snag', 'status printed a stale label')).code, 0);
    assert.equal((await h.run('snag', 'list')).code, 0);
    assert.equal(snapshot(), before, 'the project state directory changed');
    const added = JSON.parse(keyFilesBefore) as string[];
    const after = (readdirSync(keyDir, { recursive: true }) as string[]).sort();
    assert.deepEqual(after.filter((f) => !added.includes(f)), ['snags.jsonl'], 'only the snag file appeared');
    assert.ok(!readFileSync(join(dir, 'events.jsonl'), 'utf8').includes('stale label'));
  } finally { h.cleanup(); }
});

test('the snag code has no path to the run log, the approval key, the signer or the writer lock (structural)', async () => {
  const { readdirSync: ls } = await import('node:fs');
  const files = [...ls('src/snag').map((f) => join('src/snag', f)), 'src/cli/commands/snag.ts'];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(/from '([^']+)'/g)) {
      const spec = m[1]!;
      if (spec.startsWith('node:') || spec.startsWith('./') || /\/(args|errors|io)\.ts$/.test(spec) || /packet\/(redact|sanitize)\.ts$/.test(spec)) continue;
      assert.ok(/store\/state-dir\.ts$/.test(spec) || /\/snag\/index\.ts$/.test(spec), `${f} imports ${spec}`);
    }
    assert.ok(!/openRunStore|openRunLogReadOnly|ApprovalSigner|ApprovalVerifier|approvalKey|initApprovalKey|createApprovalKey|events\.jsonl|acquireWriterLock/.test(text), `${f} mentions run state or the key`);
  }
});

test('empty, whitespace, over-long, binary, unquoted and malformed input is a usage error (exit 3) that writes nothing', async () => {
  const h = makeHarness({ key: false });
  try {
    const bad: string[][] = [
      ['snag'], ['snag', ''], ['snag', '   \n\t '], ['snag', 'x'.repeat(MAX_SNAG_CHARS + 1)], ['snag', 'a\u0000b'],
      ['snag', 'two', 'words'], ['snag', 'fine', '--command', 'Not A Tag'], ['snag', 'fine', '--command', ''], ['snag', 'fine', '--text'],
      ['snag', 'list', 'extra'], ['snag', 'list', '--json', '--text'], ['snag', 'list', '--command', 'enroll'], ['snag', 'fine', '--bogus'],
    ];
    for (const argv of bad) {
      const r = await h.run(...argv);
      assert.equal(r.code, 3, JSON.stringify(argv));
      assert.match(r.err, /^error: /);
      assert.match(r.err, /usage: arcfactory snag/);
    }
    assert.equal(existsSync(snagFile(h)), false);
    assert.match((await h.run('snag', 'x'.repeat(MAX_SNAG_CHARS + 1))).err, /longer than 1000 characters/);
  } finally { h.cleanup(); }
});

test('the length bound counts characters before redaction, and the stored text is bounded', async () => {
  const h = makeHarness({ key: false });
  try {
    assert.equal((await h.run('snag', 'é'.repeat(MAX_SNAG_CHARS))).code, 0);
    assert.equal((await h.run('snag', 'pw=a '.repeat(Math.floor(MAX_SNAG_CHARS / 5)))).code, 0);
    for (const rec of lines(h) as Array<{ text: string }>) assert.ok(rec.text.length <= MAX_SNAG_CHARS * 4);
    assert.ok(readFileSync(snagFile(h)).length < 20_000);
  } finally { h.cleanup(); }
});

test('snag --json and snag list --json are machine readable; list --text is plain text with the review reminder on stderr', async () => {
  const h = makeHarness({ key: false });
  try {
    const rec = await h.run('snag', 'survey exit code was 0 but README says 2', '--json');
    assert.equal(rec.code, 0);
    const j = JSON.parse(rec.out) as { schemaVersion: number; recorded: boolean; snag: { text: string; ts: string } };
    assert.equal(j.schemaVersion, 1);
    assert.equal(j.recorded, true);
    assert.equal(j.snag.ts, '2026-12-06T10:00:00.000Z');
    await h.run('snag', 'floor --open printed no URL', '--command', 'floor');

    const list = JSON.parse((await h.run('snag', 'list', '--json')).out) as { snags: Array<{ text: string; command?: string }>; corruptLines: number };
    assert.equal(list.snags.length, 2);
    assert.equal(list.snags[1]!.command, 'floor');
    assert.equal(list.corruptLines, 0);

    const text = await h.run('snag', 'list', '--text');
    assert.equal(text.code, 0);
    assert.match(text.out, /^arcFactory snags \(2\)/);
    assert.match(text.out, /1\. \[2026-12-06T10:00:00.000Z\] survey exit code was 0/);
    assert.match(text.out, /2\. .* \(floor\) floor --open printed no URL/);
    assert.ok(!/review this/i.test(text.out), 'the reminder is not part of the text to paste');
    assert.match(text.err, /^Review this before you paste it anywhere: redaction is best effort/);

    const plain = await h.run('snag', 'list');
    assert.match(plain.out, /arcfactory snag list --text/);
    assert.match(plain.out, /File: /);
    const empty = makeHarness({ key: false });
    try {
      assert.match((await empty.run('snag', 'list')).out, /\(no snags recorded\)/);
      assert.match((await empty.run('snag', 'list', '--text')).out, /\(no snags recorded\)/);
    } finally { empty.cleanup(); }
  } finally { h.cleanup(); }
});

test('list survives a corrupt or hand-edited file: bad lines are counted, planted text is redacted and escaped again, the file is not rewritten', async () => {
  const h = makeHarness({ key: false });
  try {
    mkdirSync(join(h.stateRoot, 'arcfactory'), { recursive: true });
    const planted = JSON.stringify({ format: 1, ts: '2026-01-01T00:00:00Z', text: `leak sk-${'a1B2c3D4'.repeat(4)} \u001b[2Jfake`, command: 'x y', arcfactory: '0.1.0\nforged line', node: 'v22', platform: 'linux', redactions: 0 });
    const content = `not json\n{"format":2,"text":"x"}\n${planted}\n[]\n`;
    writeFileSync(snagFile(h), content);
    const r = await h.run('snag', 'list', '--json');
    assert.equal(r.code, 0);
    const j = JSON.parse(r.out) as { snags: Array<{ text: string; command?: string; arcfactory: string }>; corruptLines: number };
    assert.equal(j.corruptLines, 3);
    assert.equal(j.snags.length, 1);
    assert.ok(!j.snags[0]!.text.includes('sk-a1B2'));
    assert.ok(!/\u001b/.test(r.out));
    assert.equal(j.snags[0]!.command, undefined, 'an invalid tag is dropped');
    assert.ok(!j.snags[0]!.arcfactory.includes('\n'));
    const text = await h.run('snag', 'list');
    assert.match(text.out, /3 lines in it could not be read and were skipped/);
    assert.equal(readFileSync(snagFile(h), 'utf8'), content);
  } finally { h.cleanup(); }
});

test('the file stops growing at its cap and says how to proceed; arcFactory never deletes it', async () => {
  const h = makeHarness({ key: false });
  try {
    mkdirSync(join(h.stateRoot, 'arcfactory'), { recursive: true });
    writeFileSync(snagFile(h), 'x\n'.repeat(MAX_SNAG_FILE_BYTES / 2));
    const r = await h.run('snag', 'one more');
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: .*reached 1048576 bytes/);
    assert.match(r.err, /next: Run "arcfactory snag list --text"/);
    assert.equal(lstatSync(snagFile(h)).size, MAX_SNAG_FILE_BYTES);
  } finally { h.cleanup(); }
});

test('a symbolic link in the snag file\'s place is refused, not followed', { skip: process.platform === 'win32' }, async () => {
  const h = makeHarness({ key: false });
  try {
    mkdirSync(join(h.stateRoot, 'arcfactory'), { recursive: true });
    const target = join(h.stateRoot, 'elsewhere.txt');
    writeFileSync(target, 'keep\n');
    symlinkSync(target, snagFile(h));
    const r = await h.run('snag', 'hello');
    assert.equal(r.code, 1);
    assert.equal(readFileSync(target, 'utf8'), 'keep\n');
    const listed = JSON.parse((await h.run('snag', 'list', '--json')).out) as { snags: unknown[] };
    assert.deepEqual(listed.snags, []);
  } finally { h.cleanup(); }
});

test('with no home for private state the failure has the five-line shape (exit 1) and nothing is written', async () => {
  const h = makeHarness({ key: false });
  try {
    h.io.env = { PATH: process.env['PATH'] };
    h.io.platform = 'linux';
    const r = await h.run('snag', 'hello');
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: cannot locate the state directory/);
    assert.match(r.err, /stage: snag\nwork changed: no\n/);
  } finally { h.cleanup(); }
});

test('snag --help describes the command and runs nothing', async () => {
  const h = makeHarness({ key: false });
  try {
    const r = await h.run('snag', '--help');
    assert.equal(r.code, 0);
    assert.ok(r.out.startsWith('usage: arcfactory snag "<text>"'));
    assert.match(r.out, /Nothing is sent anywhere/);
    assert.match(r.out, /best effort/);
    assert.match(r.out, /not evidence for any gate/);
    assert.equal(existsSync(snagFile(h)), false);
  } finally { h.cleanup(); }
});
