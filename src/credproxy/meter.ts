// Adapted from VeriFact (MIT, same author). See NOTICE.

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] as const;
const MAX_METER_BYTES = 16 * 1024 * 1024;

/** Reads the Anthropic `usage` numbers from a JSON body or an SSE stream (the fields are cumulative, so the largest value wins). */
export class UsageMeter {
  private readonly sse: boolean;
  private buf = '';
  private size = 0;
  private overflow = false;
  private found: Usage | null = null;

  constructor(contentType: string) {
    this.sse = contentType.includes('text/event-stream');
  }

  push(chunk: Buffer): void {
    this.size += chunk.length;
    if (this.size > MAX_METER_BYTES && !this.sse) {
      this.overflow = true;
      return;
    }
    this.buf += chunk.toString('utf8');
    if (this.sse) {
      const lines = this.buf.split('\n');
      this.buf = lines.pop() ?? '';
      for (const line of lines) this.sseLine(line);
    }
  }

  /** The usage, or null when the response carried none (the caller then fails closed). */
  finish(): Usage | null {
    if (this.sse) {
      if (this.buf) this.sseLine(this.buf);
      return this.found;
    }
    if (this.overflow) return null;
    try {
      const body: unknown = JSON.parse(this.buf);
      this.merge((body as { usage?: unknown }).usage);
    } catch {
      return null;
    }
    return this.found;
  }

  private sseLine(line: string): void {
    const m = /^data:\s*(.*)$/.exec(line.trim());
    if (!m) return;
    try {
      const ev = JSON.parse(m[1]!) as { type?: string; usage?: unknown; message?: { usage?: unknown } };
      this.merge(ev.message?.usage);
      this.merge(ev.usage);
    } catch {
      /* a keepalive that is not JSON */
    }
  }

  private merge(u: unknown): void {
    if (typeof u !== 'object' || u === null) return;
    const rec = u as Record<string, unknown>;
    const next: Usage = this.found ?? { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    let any = false;
    for (const f of USAGE_FIELDS) {
      const v = rec[f];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        next[f] = Math.max(next[f], v);
        any = true;
      }
    }
    if (any) this.found = next;
  }
}
