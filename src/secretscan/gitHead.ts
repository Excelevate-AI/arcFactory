// Adapted from VeriFact (MIT, same author). See NOTICE.
import { execFile } from 'node:child_process';

export interface GitOutput { code: number | null; stdout: Buffer; stderr: string }
/** Runs `git <args>` inside one repository, with `input` on stdin. Injected in tests; never a shell. */
export type GitRunner = (args: string[], input?: string) => Promise<GitOutput>;

export interface CommitEntry {
  path: string;
  /** 0o644 or 0o755. */
  mode: number;
  size: number;
  oid: string;
}

export interface CommitTree {
  /** Full commit object id (40 hex, or 64 hex in a SHA-256 repository). */
  commit: string;
  /** Regular files, sorted by path. */
  entries: CommitEntry[];
  /** Why the tree cannot be taken whole: a symlink or a submodule. Never empty when something unsupported is there. */
  unsupported: string[];
}

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@{}^~-]{0,199}$/;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Nothing in the repository's own configuration may run anything: no fsmonitor, no pager. */
const GIT_SAFE = ['-c', 'core.fsmonitor=false', '--no-pager'];
/** Variables that would point git somewhere other than the `-C` repository. */
const REDIRECTING = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'];

export function gitRunnerFor(repo: string): GitRunner {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const k of REDIRECTING) delete env[k];
  return (args, input) =>
    new Promise((resolve) => {
      const child = execFile('git', [...GIT_SAFE, '-C', repo, ...args], { env, encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, windowsHide: true, shell: false, timeout: 300_000 }, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : null;
        resolve({ code, stdout: Buffer.from(stdout ?? Buffer.alloc(0)), stderr: Buffer.from(stderr ?? Buffer.alloc(0)).toString('utf8') || (err?.message ?? '') });
      });
      child.stdin?.on('error', () => { /* git exited before reading its input */ });
      child.stdin?.end(input ?? '');
    });
}

/**
 * Lists the committed files of `ref` from the object database. Raw blobs, not `git archive`: archive honours `export-ignore`
 * (a file the attributes hide would escape the scan) and `export-subst`, and a checkout would apply smudge filters and line-ending
 * conversion. Untracked and ignored files are never part of it. Throws `Error` when git cannot answer; the caller treats that as blocked.
 */
export async function readCommitTree(git: GitRunner, ref: string): Promise<CommitTree> {
  if (!REF_RE.test(ref)) throw new Error(`invalid git ref ${JSON.stringify(ref.slice(0, 60))}`);
  const rev = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  const commit = rev.stdout.toString('utf8').trim();
  if (rev.code !== 0 || !OID_RE.test(commit)) throw new Error(`cannot resolve ref ${JSON.stringify(ref)} to a commit`);
  const tree = await git(['ls-tree', '-r', '-z', '-l', '--full-tree', commit]);
  if (tree.code !== 0) throw new Error(`git ls-tree failed: ${tree.stderr.trim().split(/\r?\n/)[0] ?? ''}`);
  const entries: CommitEntry[] = [];
  const unsupported: string[] = [];
  for (const rec of tree.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]+) +(\d+|-)\t(.+)$/s.exec(rec);
    if (!m || !OID_RE.test(m[3]!)) throw new Error('unparseable git ls-tree output');
    const [, mode, type, oid, size, p] = m as unknown as [string, string, string, string, string, string];
    if (mode === '120000') unsupported.push(`symlink: ${p}`);
    else if (mode === '160000' || type === 'commit') unsupported.push(`submodule: ${p}`);
    else if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) unsupported.push(`unsupported entry (mode ${mode}): ${p}`);
    else entries.push({ path: p, mode: mode === '100755' ? 0o755 : 0o644, size: Number(size), oid });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  unsupported.sort();
  return { commit, entries, unsupported };
}

/** The bytes of each requested blob, keyed by object id. Throws when git does not return all of them. */
export async function readBlobs(git: GitRunner, oids: readonly string[]): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  const unique = [...new Set(oids)];
  if (unique.length === 0) return out;
  const cat = await git(['cat-file', '--batch'], `${unique.join('\n')}\n`);
  if (cat.code !== 0) throw new Error(`git cat-file failed: ${cat.stderr.trim().split(/\r?\n/)[0] ?? ''}`);
  const buf = cat.stdout;
  let off = 0;
  while (off < buf.length) {
    const nl = buf.indexOf(0x0a, off);
    if (nl === -1) throw new Error('truncated git cat-file output');
    const header = buf.subarray(off, nl).toString('latin1');
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    if (!m) throw new Error(`unexpected git cat-file header: ${header.slice(0, 80)}`);
    const size = Number(m[2]);
    const start = nl + 1;
    if (start + size + 1 > buf.length) throw new Error('truncated git cat-file output');
    out.set(m[1]!, Buffer.from(buf.subarray(start, start + size)));
    off = start + size + 1;
  }
  for (const oid of unique) if (!out.has(oid)) throw new Error(`git did not return blob ${oid}`);
  return out;
}
