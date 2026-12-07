import type { PermissionMode } from '../adapters/claude-code/index.ts';

export type Mark = 'ok' | 'blocked' | 'unknown';

export interface ChecklistItem {
  id: string;
  status: Mark;
  message: string;
  /** Exactly one repair for a `blocked` item; for an `unknown` one, how it gets resolved. */
  repair?: string;
}

/** Everything the owner supplies. arcFactory knows nothing about arcStack beyond PRD s1: no default for any of these. */
export interface Gate0Config {
  claudeCommand: string;
  /** The version the owner pinned for arcStack. */
  arcstackVersion?: string;
  /** Where that pin came from, for the report. */
  arcstackVersionSource?: string;
  /** An arcStack plugin directory to load for each call (`claude --plugin-dir`). */
  pluginDir?: string;
  /** Text that starts an arcStack role non-interactively, exactly as the owner says it works. */
  arcstackCommand?: string;
  /** Where the owner says the factory skill writes its log; only listed before and after, never guessed. */
  arcstackLogDir?: string;
  permissionMode?: PermissionMode;
  restricted?: boolean;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** Per role call. */
  timeoutMs: number;
}

export type Env = Record<string, string | undefined>;
