// Child for the key-creation race: opens the signer for the same state dir and prints the MAC of a fixed value.
import { openApprovalSigner } from '../../src/store/index.ts';

const cfg = JSON.parse(process.env['ARCF_CHILD'] ?? '{}') as { stateDir: string; keysDir: string };
const s = openApprovalSigner({ stateDir: cfg.stateDir, keysDir: cfg.keysDir });
process.stdout.write(s.ok ? s.value.sign({ probe: 1 }) : `ERROR ${s.errors.join(';')}`);
