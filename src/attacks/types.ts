/** `on` is the product as shipped. `off` removes the one guard the attack targets, for the control run only. */
export type Guard = 'on' | 'off';

/** How the control run turns the guard off. `seam`: through an option or input the shipped code already has. `reimplementation`: a naive stand-in for the guard (see controls.ts). */
export type ControlKind = 'seam' | 'reimplementation';

export interface AttackEnv {
  /** A fresh temporary directory, removed when the whole run ends. */
  scratch(prefix: string): string;
}

export interface Observation {
  /** The attack really reached the point where the guard decides. False: the run proves nothing. */
  attempted: boolean;
  /** What the attacker achieved, by name. All true without the guard and all false with it means blocked. */
  signals: Record<string, boolean>;
  detail: string;
}

export interface Attack {
  id: string;
  /** Short slug, accepted by `--only`. */
  name: string;
  /** What the attacker tries, in one or two plain sentences. */
  tries: string;
  /** The shipped guard under attack (file and function). */
  guard: string;
  control: { kind: ControlKind; note: string };
  /** What a BLOCKED result on this attack does NOT show. */
  notShown: string;
  /** Throws on any fault. A fault is never an observation. */
  run(guard: Guard, env: AttackEnv): Promise<Observation>;
}

export type Arm = { ok: true; observation: Observation } | { ok: false; error: string };

export type Status = 'BLOCKED' | 'BREACHED' | 'VACUOUS' | 'ERROR';

export interface Scored {
  status: Status;
  reason: string;
}

export interface AttackResult extends Scored {
  id: string;
  name: string;
  tries: string;
  guard: string;
  control: { kind: ControlKind; note: string };
  notShown: string;
  controlRun: Arm;
  shippedRun: Arm;
}
