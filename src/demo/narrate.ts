// The demo's transcript. Every body line carries exactly one provenance tag so no simulated line can pass as observed.
export const OBSERVED = '[OBSERVED by controller]';
export const SIMULATED = '[SIMULATED role output]';
export const HARNESS = '[SIMULATED demo harness]';
export const CHECK = '[DEMO HARNESS CHECK]';
export type Tag = typeof OBSERVED | typeof SIMULATED | typeof HARNESS | typeof CHECK;

export interface Narrator {
  readonly lines: string[];
  section(title: string): void;
  line(tag: Tag, text: string): void;
  /** A labelled header followed by an indented multi-line body (each body line starts with `| `). */
  block(tag: Tag, title: string, body: string): void;
  plain(text: string): void;
}

export function makeNarrator(sink?: (line: string) => void): Narrator {
  const lines: string[] = [];
  const push = (l: string) => { lines.push(l); sink?.(l); };
  return {
    lines,
    section(title) { push(''); push(`== ${title} ==`); },
    line(tag, text) { push(`${tag} ${text}`); },
    block(tag, title, body) {
      push(`${tag} ${title}`);
      for (const l of body.split('\n')) push(`    | ${l}`.trimEnd());
    },
    plain(text) { push(text); },
  };
}
