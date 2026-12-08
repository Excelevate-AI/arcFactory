// The lens as a read-only MCP server: JSON-RPC 2.0, one message per line. This module (with mcp-stdio.ts and what they import) is the whole server.
//
// It has NO path to project state, by construction rather than by promise:
//   - it imports only lens modules that read (load, build, walk, query, answer, paths, scope, resolve, scan, text, types) and no module of the store,
//     the run log, the ledger, approvals, the controller or the CLI;
//   - nothing it imports writes a file (the writer, persist.ts, is not in its import graph), spawns a process or opens a network connection;
//   - the tool set is exactly the five read-only tools below, each annotated readOnlyHint.
// test/lens/mcp-structure.test.ts checks all of this from the source, so a later edit that adds a write path fails a test.
import { askBlast, askCoverage, askFind, askRoute, askUsers } from './answer.ts';
import type { IndexNote } from './answer.ts';
import type { Loaded } from './load.ts';
import { buildGraph } from './query.ts';
import type { Graph } from './query.ts';
import { scrubDeep } from './text.ts';

export const SERVER_NAME = 'arcfactory-lens';
export const SERVER_VERSION = '0.1.0';
export const SUPPORTED_PROTOCOLS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const TOOL_NAMES = ['lens_find', 'lens_users', 'lens_blast', 'lens_route', 'lens_coverage'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const INSTRUCTIONS = [
  'ADVISORY static code index (our own line scan of TypeScript/JavaScript and Python; no type resolution, no code is run).',
  'Not a boundary and not evidence for any gate. Every answer lists its coverage: other languages are reported as not indexed, never as empty.',
  'Read-only: these tools never write a file, spawn a process or touch project state. Paths are repository-relative and confined to the repository root.',
].join(' ');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const str = (description: string): { type: 'string'; description: string; minLength: number; maxLength: number } => ({ type: 'string', description, minLength: 1, maxLength: 1024 });
const int = (description: string, min: number, max: number): { type: 'integer'; description: string; minimum: number; maximum: number } => ({ type: 'integer', description, minimum: min, maximum: max });

interface ToolDef { name: ToolName; description: string; inputSchema: Record<string, unknown>; annotations: typeof READ_ONLY }
export const TOOLS: readonly ToolDef[] = [
  { name: 'lens_find', description: 'Find files and top-level symbols by exact name or path. Advisory: a static name index. Several matches are all listed; none is chosen.', annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: { name: str('A symbol name, a file name, or a repository-relative path') }, required: ['name'], additionalProperties: false } },
  { name: 'lens_users', description: 'Who imports (and, for a symbol, calls) a file or symbol. Advisory. Name a file path, `path#symbol`, or a symbol name; an ambiguous name returns candidates.', annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: { target: str('A repository-relative file path, `path#symbol`, or a symbol name'), limit: int('Most entries per list (default 100)', 1, 1000) }, required: ['target'], additionalProperties: false } },
  { name: 'lens_blast', description: 'Transitive importers of a file, by depth, with counts. Advisory; output is capped and says so.', annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: { file: str('A repository-relative file path'), depth: int('Deepest level (default 8)', 1, 50), limit: int('Most files listed (default 100)', 1, 1000) }, required: ['file'], additionalProperties: false } },
  { name: 'lens_route', description: 'Shortest chain of imports between two files, or "no static route found" with the coverage that limits the answer. Advisory.', annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: { from: str('A repository-relative file path'), to: str('A repository-relative file path') }, required: ['from', 'to'], additionalProperties: false } },
  { name: 'lens_coverage', description: 'What the index covers: files indexed, languages not indexed, skipped files, import resolution counts, and the limits of the scan.', annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

export interface ServerOptions {
  /** Absolute repository root. Path arguments are confined to it. */
  root: string;
  /** Loads the index (saved one brought up to date in memory, or built in memory). Must not write. */
  load: () => Loaded;
  /** Milliseconds; injected so tests need no real clock. */
  now?: () => number;
  /** Reload at most this often. Default 3000. */
  refreshMs?: number;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

const reply = (id: unknown, result: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, result });
const failure = (id: unknown, code: number, message: string): string => JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export interface LensServer {
  /** One input line in; the response line (no newline) out, or null when the message needs none (a notification). */
  handle(line: string): string | null;
}

export function createLensServer(opts: ServerOptions): LensServer {
  const now = opts.now ?? (() => Date.now());
  const refreshMs = opts.refreshMs ?? 3000;
  let cached: { graph: Graph; note: IndexNote; at: number } | null = null;

  const state = (): { graph: Graph; note: IndexNote } => {
    const t = now();
    if (cached === null || t - cached.at >= refreshMs) {
      const l = opts.load();
      const note: IndexNote = { hash: l.index.indexHash, saved: l.saved, ...(l.reason ? { reason: l.reason } : {}), filesScanned: l.stats.scanned, filesReused: l.stats.reused };
      cached = { graph: cached !== null && cached.note.hash === note.hash ? cached.graph : buildGraph(l.index), note, at: t };
    }
    return cached;
  };

  const textResult = (answer: { status: string }): Json => {
    const clean = scrubDeep(answer);
    return { content: [{ type: 'text', text: JSON.stringify(clean, null, 2) }], structuredContent: clean, isError: answer.status === 'refused' };
  };
  const argError = (message: string): Json => ({ content: [{ type: 'text', text: message }], isError: true });

  const call = (name: string, args: Json): Json => {
    const def = TOOLS.find((t) => t.name === name)!;
    const allowed = new Set(Object.keys((def.inputSchema as { properties: Json }).properties));
    for (const k of Object.keys(args)) if (!allowed.has(k)) return argError(`unknown argument "${k.slice(0, 40)}" for ${name}`);
    const need = (def.inputSchema as { required?: string[] }).required ?? [];
    for (const k of need) if (typeof args[k] !== 'string' || args[k] === '') return argError(`${name} needs "${k}" as a non-empty string`);
    const optInt = (k: string, lo: number, hi: number): number | undefined | null => {
      const v = args[k];
      if (v === undefined) return undefined;
      return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : null;
    };
    const depth = name === 'lens_blast' ? optInt('depth', 1, 50) : undefined;
    const limit = name === 'lens_users' || name === 'lens_blast' ? optInt('limit', 1, 1000) : undefined;
    if (depth === null || limit === null) return argError(`${name}: depth must be an integer 1 to 50 and limit an integer 1 to 1000`);
    const { graph, note } = state();
    const root = opts.root;
    switch (name as ToolName) {
      case 'lens_find': return textResult(askFind(graph, note, args['name'] as string, { root }));
      case 'lens_users': return textResult(askUsers(graph, note, args['target'] as string, { root, ...(limit !== undefined ? { limit } : {}) }));
      case 'lens_blast': return textResult(askBlast(graph, note, args['file'] as string, { root, ...(depth !== undefined ? { depth } : {}), ...(limit !== undefined ? { limit } : {}) }));
      case 'lens_route': return textResult(askRoute(graph, note, args['from'] as string, args['to'] as string, { root }));
      case 'lens_coverage': return textResult(askCoverage(graph, note));
    }
  };

  return {
    handle(line: string): string | null {
      let msg: unknown;
      try { msg = JSON.parse(line); } catch { return failure(null, -32700, 'parse error: the line is not valid JSON'); }
      if (Array.isArray(msg)) return failure(null, -32600, 'invalid request: batches are not supported');
      if (!isObj(msg) || msg['jsonrpc'] !== '2.0' || typeof msg['method'] !== 'string') return failure(isObj(msg) ? msg['id'] : null, -32600, 'invalid request');
      const hasId = Object.hasOwn(msg, 'id');
      const id = msg['id'];
      if (hasId && !(typeof id === 'string' || typeof id === 'number')) return failure(null, -32600, 'invalid request: id must be a string or a number');
      const method = msg['method'];
      const params = isObj(msg['params']) ? msg['params'] : {};
      if (!hasId) return null; // a notification (notifications/initialized, notifications/cancelled, ...): never answered
      try {
        switch (method) {
          case 'initialize': {
            const asked = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '';
            return reply(id, {
              protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
              instructions: INSTRUCTIONS,
            });
          }
          case 'ping': return reply(id, {});
          case 'tools/list': return reply(id, { tools: TOOLS });
          case 'tools/call': {
            const name = params['name'];
            if (typeof name !== 'string' || !TOOLS.some((t) => t.name === name)) return failure(id, -32602, `unknown tool "${typeof name === 'string' ? name.slice(0, 60) : ''}"`);
            const args = params['arguments'];
            if (args !== undefined && !isObj(args)) return failure(id, -32602, 'arguments must be an object');
            return reply(id, call(name, args ?? {}));
          }
          default: return failure(id, -32601, `method not found: ${method.slice(0, 60)}`);
        }
      } catch (e) {
        return failure(id, -32603, `internal error: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
      }
    },
  };
}

export const MAX_LINE_CHARS = 1024 * 1024;

/**
 * Feed every input line to the server and write each response line. A line over MAX_LINE_CHARS is refused with a JSON-RPC error, not parsed.
 * Resolves when the input ends (`readLine` returns null). Only reads lines and calls `write`.
 */
export async function serveLines(server: LensServer, readLine: () => Promise<string | null>, write: (text: string) => void): Promise<void> {
  for (let line = await readLine(); line !== null; line = await readLine()) {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (text.trim() === '') continue;
    const out = text.length > MAX_LINE_CHARS ? failure(null, -32600, 'invalid request: line longer than 1 MiB') : server.handle(text);
    if (out !== null) write(`${out}\n`);
  }
}
