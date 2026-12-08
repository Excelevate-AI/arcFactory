import { guardChanges } from '../checks/index.ts';
import { classifyRisk } from '../policy/index.ts';

export type GuardCategory = 'auth' | 'payments' | 'migrations' | 'secrets' | 'infra' | 'ci' | 'dependencies' | 'security-config';

export interface GuardMatch {
  /** The guard path to put in a check's `guardPaths`: a directory ending in "/" or one exact file. */
  path: string;
  category: GuardCategory;
  reason: string;
  /** The default guard (CI workflows, tests, config, the factory's own files) already flags this path. */
  alreadyGuarded: boolean;
  /** Gates the risk rules already require when a slice's allowed paths include it (empty when none). */
  gates: string[];
}

interface Rule {
  category: GuardCategory;
  why: string;
  /** Directory names (a path segment equal to one of these guards the directory). */
  dirs?: readonly string[];
  /** File base names without extension (`session.ts`), matched case-insensitively. */
  stems?: readonly string[];
  /** Exact file names or patterns for the file name. */
  files?: readonly RegExp[];
  /** Exact prefix (several segments), for example `.github/workflows`. */
  prefixes?: readonly string[];
}

const RULES: readonly Rule[] = [
  { category: 'auth', why: 'authentication, sessions or login code', dirs: ['auth', 'authn', 'authz', 'authentication', 'authorization', 'login', 'signin', 'sign-in', 'session', 'sessions', 'oauth', 'sso', 'jwt', 'passport'], stems: ['auth', 'authn', 'authz', 'login', 'signin', 'session', 'oauth', 'sso', 'jwt'] },
  { category: 'payments', why: 'payments or billing code', dirs: ['payment', 'payments', 'billing', 'stripe', 'paypal', 'invoice', 'invoices', 'checkout'], stems: ['payment', 'payments', 'billing', 'stripe', 'paypal', 'invoice', 'invoices'] },
  { category: 'migrations', why: 'database migrations or schema', dirs: ['migrations', 'migrate', 'alembic'], files: [/^schema\.prisma$/, /^schema\.rb$/, /^structure\.sql$/, /^flyway\.conf$/] },
  { category: 'secrets', why: 'secrets, keys or environment files', dirs: ['secrets', 'secret', 'credentials'], files: [/^\.env(?:\.(?!example$|sample$|template$|dist$)[^/]+)?$/, /\.(?:pem|p12|pfx|key|keystore|jks)$/, /^id_(?:rsa|ed25519|ecdsa)[^/]*$/, /^\.htpasswd$/, /^credentials(?:\.[^/]+)?$/] },
  { category: 'infra', why: 'infrastructure, deployment or container definitions', dirs: ['terraform', 'infra', 'infrastructure', 'k8s', 'kubernetes', 'helm', 'ansible', 'pulumi', 'cdk', 'deploy', 'deployment'], files: [/\.tf$/, /^Dockerfile(?:\.[^/]+)?$/, /^docker-compose[^/]*\.ya?ml$/, /^Chart\.yaml$/] },
  { category: 'ci', why: 'CI/CD or commit-hook definitions', prefixes: ['.github/workflows', '.circleci', '.buildkite', '.husky'], files: [/^\.gitlab-ci\.ya?ml$/, /^Jenkinsfile$/, /^azure-pipelines\.ya?ml$/, /^\.travis\.ya?ml$/, /^bitbucket-pipelines\.ya?ml$/, /^\.pre-commit-config\.ya?ml$/] },
  {
    category: 'dependencies', why: 'lockfile or dependency manifest',
    files: [
      /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|package\.json)$/,
      /^(?:poetry\.lock|Pipfile|Pipfile\.lock|requirements[^/]*\.txt|pyproject\.toml|uv\.lock)$/,
      /^(?:go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|Gemfile|Gemfile\.lock|composer\.json|composer\.lock|pom\.xml|packages\.lock\.json)$/,
      /^build\.gradle(?:\.kts)?$/, /^gradle\.lockfile$/, /\.csproj$/,
    ],
  },
  { category: 'security-config', why: 'ownership, security policy or package-registry configuration', files: [/^CODEOWNERS$/, /^SECURITY\.md$/, /^\.snyk$/, /^\.gitleaks\.toml$/, /^\.npmrc$/, /^\.yarnrc(?:\.yml)?$/, /^\.pypirc$/, /^\.gitmodules$/] },
];

const stemOf = (name: string): string => name.replace(/\.[^.]*$/, '').toLowerCase();

function matchOne(segs: readonly string[]): { rule: Rule; path: string } | null {
  const name = segs[segs.length - 1]!;
  const dirs = segs.slice(0, -1);
  for (const rule of RULES) {
    for (const pre of rule.prefixes ?? []) {
      const p = pre.split('/');
      if (p.every((s, i) => dirs[i] === s)) return { rule, path: `${pre}/` };
    }
    if (rule.dirs) {
      const i = dirs.findIndex((d) => rule.dirs!.includes(d.toLowerCase()));
      if (i >= 0) return { rule, path: `${dirs.slice(0, i + 1).join('/')}/` };
    }
    if (rule.files?.some((re) => re.test(name))) return { rule, path: segs.join('/') };
    if (rule.stems?.includes(stemOf(name)) && name.includes('.')) return { rule, path: segs.join('/') };
  }
  return null;
}

/**
 * Candidate guard paths from file paths alone (never file content): a path segment (or a file's base name) that names an area a maker
 * must not change without a human gate. Deterministic, deduplicated, directories before the files inside them, capped at `max`.
 */
export function guardCandidates(files: readonly string[], opts: { max?: number } = {}): GuardMatch[] {
  const max = opts.max ?? 60;
  const found = new Map<string, GuardMatch>();
  for (const f of [...files].sort()) {
    const hit = matchOne(f.split('/'));
    if (!hit || found.has(hit.path)) continue;
    const probe = hit.path.endsWith('/') ? `${hit.path}x` : hit.path;
    found.set(hit.path, {
      path: hit.path, category: hit.rule.category,
      reason: `${hit.rule.why} (${hit.path.endsWith('/') ? 'directory' : 'file'} name matches)`,
      alreadyGuarded: guardChanges([probe], []).flagged,
      gates: classifyRisk({ requestedSize: 'feature', changedPaths: [probe] }).requiredGates,
    });
  }
  // A file inside an already-matched directory adds nothing.
  const dirsFound = [...found.keys()].filter((k) => k.endsWith('/'));
  const kept = [...found.values()].filter((m) => m.path.endsWith('/') || !dirsFound.some((d) => m.path.startsWith(d)));
  return kept.slice(0, max);
}
