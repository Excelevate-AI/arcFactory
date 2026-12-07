/**
 * What `claude -p --output-format json` printed, reduced to the one candidate result object (or the raw text when there is
 * none). Prose is never interpreted: the only thing extracted is a single top-level JSON object, and `invokeRole`'s
 * validator decides whether it is a result.
 */
export interface ParsedClaudeOutput {
  /** The one JSON object found, or the raw text (which `invokeRole` then blocks as malformed). */
  candidate: unknown;
  /** The session id the CLI reported, when its output named one. */
  reportedSessionId?: string;
  /** Set when the CLI's own envelope said the run failed. */
  cliError?: string;
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Every balanced top-level `{...}` region of `text` that parses as a JSON object; strings and escapes are respected. */
export function topLevelJsonObjects(text: string): Obj[] {
  const found: Obj[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"' && depth > 0) { inString = true; continue; }
    if (c === '{') { if (depth === 0) start = i; depth++; continue; }
    if (c === '}' && depth > 0) {
      depth--;
      if (depth === 0) {
        try {
          const v: unknown = JSON.parse(text.slice(start, i + 1));
          if (isObj(v)) found.push(v);
        } catch { /* not JSON: ignored, e.g. prose in braces */ }
      }
    }
  }
  return found;
}

/** The single JSON object in `text`, or undefined when there are none or several (ambiguity is never resolved by guessing). */
export function singleJsonObject(text: string): Obj | undefined {
  const all = topLevelJsonObjects(text);
  return all.length === 1 ? all[0] : undefined;
}

function isEnvelope(o: Obj): boolean {
  return !('schemaVersion' in o) && (o['type'] === 'result' || 'result' in o || 'structured_output' in o);
}

export function parseClaudeOutput(stdout: string): ParsedClaudeOutput {
  let whole: unknown;
  try { whole = JSON.parse(stdout); } catch { whole = undefined; }
  if (isObj(whole) && isEnvelope(whole)) {
    const sid = typeof whole['session_id'] === 'string' && whole['session_id'] !== '' ? whole['session_id'] : undefined;
    const base = sid ? { reportedSessionId: sid } : {};
    if (whole['is_error'] === true) {
      const detail = typeof whole['result'] === 'string' ? whole['result'] : typeof whole['subtype'] === 'string' ? whole['subtype'] : 'no detail';
      return { ...base, candidate: stdout, cliError: `claude reported an error: ${detail.slice(0, 300)}` };
    }
    if (isObj(whole['structured_output'])) return { ...base, candidate: whole['structured_output'] };
    const text = typeof whole['result'] === 'string' ? whole['result'] : '';
    return { ...base, candidate: singleJsonObject(text) ?? text };
  }
  if (isObj(whole)) return { candidate: whole };
  return { candidate: singleJsonObject(stdout) ?? stdout };
}
