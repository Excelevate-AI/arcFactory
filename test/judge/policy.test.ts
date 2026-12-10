import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePolicy } from '../../src/project/index.ts';
import { JUDGE_COMMAND } from '../../src/domain/types.ts';

const base = { projectId: 'p', arcstackVersion: '1.0.0' };
const unit = { id: 'unit', command: 'node', timeoutMs: 1000 };
const judge = { id: 'hidden', kind: 'judge', judge: { suiteId: 'suite-1' }, timeoutMs: 60_000 };
const errors = (checks: unknown[]): string[] => { const r = validatePolicy({ ...base, checks }); return r.ok ? [] : r.errors; };

describe('project policy: the judge check kind', () => {
  test('a judge check names an approved suite id and carries no command', () => {
    const r = validatePolicy({ ...base, checks: [unit, judge] });
    assert.ok(r.ok, r.ok ? '' : r.errors.join('; '));
    const def = r.ok ? r.value.checks.find((c) => c.id === 'hidden')! : undefined;
    assert.equal(def?.kind, 'judge');
    assert.deepEqual(def?.judge, { suiteId: 'suite-1' });
    assert.equal(def?.command, JUDGE_COMMAND);
    assert.deepEqual(def?.args, []);
    assert.equal(def?.required, true, 'required by default, like every check');
  });

  test('the placeholder command is not an executable name, so no process can ever be started from it', () => {
    assert.ok(JUDGE_COMMAND.includes(':'));
  });

  test('a judge check without a judge block is refused', () => {
    assert.match(errors([unit, { id: 'hidden', kind: 'judge', timeoutMs: 1000 }]).join('\n'), /judge: required for a check of kind "judge"/);
  });

  test('a judge check may not carry a command or args (it runs none)', () => {
    const e = errors([unit, { ...judge, command: 'node', args: ['x'] }]).join('\n');
    assert.match(e, /command: a judge check runs no command/);
    assert.match(e, /args: a judge check runs no command/);
  });

  test('only a judge check may carry a judge block', () => {
    assert.match(errors([{ ...unit, judge: { suiteId: 'suite-1' } }]).join('\n'), /only a check of kind "judge" may carry a judge block/);
  });

  test('a bad suite id, an unknown key and a non-object are refused', () => {
    for (const j of [{ suiteId: '' }, { suiteId: '../x' }, { suiteId: 'a b' }, { suiteId: 5 }, {}, 'suite-1', null]) {
      assert.ok(errors([unit, { ...judge, judge: j }]).length > 0, JSON.stringify(j));
    }
    assert.match(errors([unit, { ...judge, judge: { suiteId: 's1', path: '/x' } }]).join('\n'), /unknown key/);
  });

  test('the recipe holds the suite id only: no path, and no test content', () => {
    const r = validatePolicy({ ...base, checks: [unit, judge] });
    assert.ok(!JSON.stringify(r.ok ? r.value : {}).includes('files'));
  });
});
