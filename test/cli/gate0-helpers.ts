// Gate 0 CLI harness: the usual real temp repo and real Io, plus a SIMULATED `claude` on PATH.
import { makeHarness } from './helpers.ts';
import type { Harness, HarnessOptions } from './helpers.ts';
import { installFakeClaude } from '../fixtures/fake-claude/index.ts';
import type { FakeClaude, FakeConfig } from '../fixtures/fake-claude/index.ts';

export interface Gate0Harness extends Harness { fake: FakeClaude }

/** `probes` is left to the real defaults on purpose: they run `git`, `sh` and the fake `claude plugin list` for real. */
export function makeGate0Harness(cfg: FakeConfig = {}, o: HarnessOptions = {}): Gate0Harness {
  const h = makeHarness({ noRunner: true, ...o });
  const fake = installFakeClaude(cfg);
  h.io.env = fake.env(h.io.env);
  delete h.io.probes;
  const cleanup = h.cleanup;
  return Object.assign(h, { fake, cleanup() { fake.cleanup(); cleanup(); } });
}
