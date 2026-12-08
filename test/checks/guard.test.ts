import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardChanges, detectWeakenedTests } from '../../src/checks/index.ts';
import type { CheckDefinition } from '../../src/domain/types.ts';
import { nodeCheck } from './helpers.ts';

const defs: CheckDefinition[] = [
  nodeCheck('unit', '', { guardPaths: ['fixtures/', 'config/*.json', 'golden/**/*.txt'] }),
  nodeCheck('lint', ''),
];

test('ordinary source changes are not flagged', () => {
  assert.deepEqual(guardChanges(['src/app.ts', 'README.md'], defs), { flagged: false, paths: [], requiresIndependentReview: true });
});

test('test, CI and factory locations are flagged', () => {
  const changed = [
    '.github/workflows/ci.yml', 'src/a.test.ts', 'src/deep/b.spec.js', 'test/x.ts', 'tests/y.py',
    'pkg/__tests__/z.ts', '.arcfactory/project.json', 'src/app.ts',
  ];
  const g = guardChanges(changed, defs);
  assert.equal(g.flagged, true);
  assert.equal(g.requiresIndependentReview, true);
  assert.deepEqual(g.paths, changed.slice(0, 7));
});

test('configured guardPaths match by prefix and by glob', () => {
  const g = guardChanges(['fixtures/data/a.json', 'config/prod.json', 'config/sub/prod.json', 'golden/a/b/out.txt', 'golden/out.md'], defs);
  assert.deepEqual(g.paths, ['fixtures/data/a.json', 'config/prod.json', 'golden/a/b/out.txt']);
});

test('Windows-style separators and ./ prefixes are normalised', () => {
  const g = guardChanges(['.github\\workflows\\ci.yml', '.\\tests\\a.ts', 'src\\ok.ts'], defs);
  assert.deepEqual(g.paths, ['.github\\workflows\\ci.yml', '.\\tests\\a.ts']);
});

test('lookalike names are not flagged', () => {
  assert.equal(guardChanges(['src/latest/a.ts', 'src/contest.ts', 'mytest/a.ts'], defs).flagged, false);
});

test('D5: files a configured check names in its own args, and the manifest and config a script runner reads, are guard paths', () => {
  const script: CheckDefinition = { id: 'v', kind: 'test', command: process.execPath, args: ['scripts/verify.cjs', '--config=conf/rules.json', '--flag', 'tests/'], timeoutMs: 1, required: true };
  const g = guardChanges(['scripts/verify.cjs', 'conf/rules.json', 'scripts/other.cjs', 'src/app.ts'], [script]);
  assert.deepEqual(g.paths, ['scripts/verify.cjs', 'conf/rules.json']);
  const sub: CheckDefinition = { ...script, cwd: 'pkg', args: ['run.mjs'] };
  assert.deepEqual(guardChanges(['pkg/run.mjs', 'run.mjs'], [sub]).paths, ['pkg/run.mjs']);
  const npm: CheckDefinition = { id: 'n', kind: 'test', command: 'npm', args: ['test'], timeoutMs: 1, required: true };
  assert.deepEqual(guardChanges(['package.json', 'src/package.json', 'jest.config.js', 'tsconfig.build.json', 'src/app.ts'], [npm]).paths, ['package.json', 'jest.config.js', 'tsconfig.build.json']);
  assert.equal(guardChanges(['scripts/verify.cjs'], []).flagged, false, 'with no configured check there is nothing to derive from');
});

test('D6: the approved plan (docs/arcfactory) and the recipe (.arcfactory) are guard paths; other docs are not', () => {
  const g = guardChanges(['docs/arcfactory/map.json', 'docs/arcfactory/proof/p.md', '.arcfactory/project.json', 'docs/readme.md'], defs);
  assert.deepEqual(g.paths, ['docs/arcfactory/map.json', 'docs/arcfactory/proof/p.md', '.arcfactory/project.json']);
});

const diff = (body: string) => `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n${body}\n`;

test('detectWeakenedTests: removed assertions are surfaced', () => {
  const f = detectWeakenedTests(diff(' it("a", () => {\n-  assert.equal(add(1,2), 3);\n+  // gone\n })'));
  assert.equal(f.length, 1);
  assert.match(f[0]!, /removed assertion/);
  assert.match(f[0]!, /assert\.equal\(add/);
  assert.equal(detectWeakenedTests(diff('-  expect(x).toBe(1);')).length, 1);
  assert.equal(detectWeakenedTests(diff('-  self.assertEqual(a, b)')).length, 1);
  assert.equal(detectWeakenedTests(diff('-  assert result == 3')).length, 1);
});

test('detectWeakenedTests: added skips, only and trivial assertions are surfaced', () => {
  for (const line of [
    '+it.skip("a", () => {})', '+test.skip("a", f)', '+xit("a", f)', '+xdescribe("a", f)', '+describe.skip("a", f)',
    '+@pytest.mark.skip(reason="flaky")', '+it.only("a", f)', '+  expect(true).toBe(true)', '+  assert.ok(true)',
    '+test("a", { skip: true }, f)',
  ]) {
    const f = detectWeakenedTests(diff(line));
    assert.equal(f.length, 1, line);
  }
});

test('detectWeakenedTests: lowered thresholds are surfaced, raised ones are not', () => {
  const lowered = detectWeakenedTests(diff('-  "coverageThreshold": 90,\n+  "coverageThreshold": 70,'));
  assert.ok(lowered.some((s) => /lowered threshold/.test(s)));
  assert.equal(detectWeakenedTests(diff('-  "coverageThreshold": 70,\n+  "coverageThreshold": 90,')).length, 0);
  assert.ok(detectWeakenedTests(diff('-  minCoverage: 0.9\n+  minCoverage: 0.5')).some((s) => /lowered threshold/.test(s)));
});

test('detectWeakenedTests: a clean diff, context lines and file headers produce nothing', () => {
  assert.deepEqual(detectWeakenedTests(diff(' assert.equal(1, 1);\n+  assert.equal(2, 2);\n+  const x = 1;')), []);
  // header lines "--- a/x" / "+++ b/x" must not be read as removed/added content
  assert.deepEqual(detectWeakenedTests('--- a/assert.ts\n+++ b/skip.ts\n'), []);
});

test('replacing an assertion with an equivalent one is still reported once (reviewer decides)', () => {
  const f = detectWeakenedTests(diff('-  assert.equal(a, 1);\n+  assert.equal(a, 2);'));
  assert.equal(f.length, 1);
});

test('N3/N6: Go, pytest, JUnit/Kotlin test files and the python/make/gradle drivers are guard paths; a new, ordinary source file is not', () => {
  const py: CheckDefinition = { id: 'p', kind: 'test', command: 'python', args: ['-m', 'pytest'], timeoutMs: 1, required: true };
  const tests = ['pkg/auth_test.go', 'app/test_models.py', 'app/models_test.py', 'conftest.py', 'src/AuthTest.java', 'src/AuthTests.kt', 'src/AuthIT.java', 'spec/a_spec.rb', '.gitmodules', 'sub/.gitmodules'];
  assert.deepEqual(guardChanges(tests, []).paths, tests, 'name-based: no configured check is needed');
  const drivers = ['pytest.ini', 'tox.ini', 'setup.cfg', 'pyproject.toml', '.coveragerc', 'Makefile', 'justfile', 'karma.conf.js', 'vitest.config.ts', 'build.gradle.kts', 'Cargo.toml'];
  assert.deepEqual(guardChanges(drivers, [py]).paths, drivers);
  assert.equal(guardChanges(drivers, []).flagged, false, 'drivers are config: derived from a configured check, as before');
  assert.equal(guardChanges(['pkg/auth.go', 'app/models.py', 'src/Auth.java', 'src/latest.py', 'src/testing_utils.go', 'src/Testimonial.java'], [py]).flagged, false);
});

test('N3/N4: skips and removed assertions are recognised in Go, pytest, JUnit and Rust; adding an ordinary test is not weakening', () => {
  const added = ['\tt.Skip("later")', '\tt.Skipf("x %d", 1)', '    pytest.skip("later")', '    @pytest.mark.xfail', '    self.skipTest("x")', '    @Disabled', '    @Ignore("x")', '#[ignore]', '  fit("a", f)'];
  for (const l of added) assert.equal(detectWeakenedTests(diff(`+${l}`)).length, 1, l);
  const removed = ['\tassert_eq!(add(1, 2), 3);', '\tassert!(ok);', '\trequire.Equal(t, 3, Add(1, 2))', '\tassert.NoError(t, err)', '\tif got != want { t.Errorf("bad %v", got) }', '    with pytest.raises(ValueError):', '    assertThat(x).isEqualTo(3);'];
  for (const l of removed) assert.equal(detectWeakenedTests(diff(`-${l}`)).length, 1, l);
  const benign = ['+func TestNew(t *testing.T) {', '+\trequire.Equal(t, 3, Add(1, 2))', '+    def test_new(self):', '+    @Test', '+    assert_eq!(add(1, 2), 3);', '-\tlet x = 1;', '-const require = createRequire(import.meta.url)', '-  const r = require("x")', '-  x.assertive = true'];
  for (const l of benign) assert.deepEqual(detectWeakenedTests(diff(l)), [], l);
});

test('N5: a lowered coverage gate is reported under branches, fail_under, --cov-fail-under; raising it or an unrelated number is not', () => {
  for (const d of ['-    "branches": 80,\n+    "branches": 10,', '-fail_under = 90\n+fail_under = 10', '-addopts = --cov-fail-under=90\n+addopts = --cov-fail-under=10', '-  lines: 90\n+  lines: 50']) {
    assert.ok(detectWeakenedTests(diff(d)).some((s) => /lowered threshold/.test(s)), d);
  }
  for (const d of ['-fail_under = 80\n+fail_under = 90', '-retries = 5\n+retries = 1', '-timeout = 90\n+timeout = 10']) assert.deepEqual(detectWeakenedTests(diff(d)), [], d);
});
