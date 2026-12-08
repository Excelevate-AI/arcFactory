// Child for the key-creation race: runs the explicit `init` key step for the same state dir and prints its outcome and the key's fingerprint.
import { initApprovalKey } from '../../src/store/index.ts';
import { systemClock } from '../../src/domain/types.ts';

const cfg = JSON.parse(process.env['ARCF_CHILD'] ?? '{}') as { stateDir: string; keysDir?: string };
const r = initApprovalKey({ stateDir: cfg.stateDir, ...(cfg.keysDir ? { keysDir: cfg.keysDir } : {}), clock: systemClock });
process.stdout.write(r.ok ? `${r.value.kind} ${r.value.fingerprint ?? ''}` : `ERROR ${r.errors.join(';')}`);
