import type { Invocation } from './schema.ts';
import type { RoleRunner } from './invoke.ts';

export type ScriptStep = unknown;
export type Script = ((invocation: Invocation) => unknown) | readonly unknown[];

const simulated = new WeakSet<object>();

/**
 * Deterministic fake runner for tests and the demo. Give it a function, or a queue of raw
 * responses consumed in order (an exhausted queue rejects). Use `isSimulated` to label its output.
 */
export function scriptedRunner(script: Script): RoleRunner {
  const queue = typeof script === 'function' ? undefined : [...script];
  const runner: RoleRunner = {
    run(invocation) {
      if (typeof script === 'function') return script(invocation);
      if (queue!.length === 0) return Promise.reject(new Error('scriptedRunner: script exhausted'));
      return queue!.shift();
    },
  };
  simulated.add(runner);
  return runner;
}

/** True when the runner produces simulated (non-observed) results. */
export function isSimulated(runner: RoleRunner): boolean {
  return simulated.has(runner);
}
