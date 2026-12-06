// Shared by the fault-injection child process and the parent test, so both build the identical project.
import type { ProjectMap, ProjectPolicy } from '../../src/domain/types.ts';
import { baseMap, basePolicy, baseSlice, nodeCheck, UNIT_SCRIPT } from '../controller/harness.ts';

/** Two required checks, so a crash can land between the first receipt and the second. */
export function recoveryMap(): ProjectMap {
  return baseMap({
    acceptance: [{ id: 'AC-1', text: 'done.txt says done', checkIds: ['unit', 'lint'] }],
    slices: [baseSlice({ checkIds: ['unit', 'lint'] })],
  });
}

export function recoveryPolicy(): ProjectPolicy {
  return basePolicy({ checks: [nodeCheck('unit', UNIT_SCRIPT), nodeCheck('lint', 'process.exit(0)')] });
}

export const RUN_ID = 'run-1';
