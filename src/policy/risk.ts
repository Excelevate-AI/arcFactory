import { SIZE_ORDER } from '../domain/types.ts';
import type { Job, Size } from '../domain/types.ts';
import { maxSize } from '../domain/digest.ts';

export interface RiskInput {
  text?: string;
  changedPaths?: string[];
  requestedSize: Size;
  job?: Job;
}

export interface RiskResult {
  size: Size;
  raisedFrom?: Size;
  triggers: string[];
  requiredGates: string[];
}

/** A size can be raised, never lowered. */
export function raiseSize(a: Size, b: Size): Size {
  return maxSize(SIZE_ORDER, a, b);
}

interface Category {
  name: string;
  /** Severe categories raise even a Spike straight to Product; the rest raise a Spike to Feature. */
  severe: boolean;
  gates: string[];
  keywords: RegExp;
  paths: RegExp;
}

const CATEGORIES: readonly Category[] = [
  {
    name: 'authentication', severe: true, gates: ['security_review'],
    keywords: /\b(authenticat\w*|authoris\w*|authoriz\w*|auth|login|log in|sign[- ]?in|passwords?|oauth\w*|sso|jwt|mfa|2fa|two[- ]factor|session tokens?)\b/i,
    paths: /(^|\/)(auth|authn|authz|authentication|authorization|login|oauth|sso)s?(\/|\.|-|_|$)/i,
  },
  {
    name: 'payments', severe: true, gates: ['security_review'],
    keywords: /\b(payments?|billing|stripe|paypal|credit cards?|card numbers?|invoic\w*|refunds?)\b/i,
    paths: /(^|\/)(payments?|billing|stripe|invoices?)(\/|\.|-|_|$)/i,
  },
  {
    name: 'personal data', severe: true, gates: ['privacy_review', 'data_permission_approval'],
    keywords: /\b(pii|personal(ly)?[- ](identifiable )?(data|information)|gdpr|ccpa|hipaa|ssn|social security|date of birth|home address(es)?|phone numbers?|email addresses|medical records?|health data)\b/i,
    paths: /(^|\/)(pii|gdpr|privacy|personal[-_]?data)(\/|\.|-|_|$)/i,
  },
  {
    name: 'secrets', severe: true, gates: ['security_review'],
    keywords: /(^|[^\w])\.env\b|\b(secrets?|api[- ]?keys?|credentials?|private keys?|access tokens?|passphrases?)\b/i,
    paths: /(^|\/)(\.env(\..*)?|[^/]*\.(pem|p12|pfx)|id_(rsa|ed25519)[^/]*|secrets?|credentials?(\.[^/]*)?)(\/|$)/i,
  },
  {
    name: 'schema or migrations', severe: false, gates: ['migration_review', 'rollback_plan'],
    keywords: /\b(migrations?|schema|alter table|drop table)\b/i,
    paths: /(^|\/)(migrations?|alembic|prisma\/migrations|db\/migrate)(\/|$)|(^|\/)schema\.[a-z]+$|\.sql$/i,
  },
  {
    name: 'deployment', severe: false, gates: ['human_release_authority'],
    keywords: /\b(deploy\w*|release pipeline|ci\/cd|kubernetes|helm|terraform|rollouts?|infrastructure as code|production (environment|database|server|traffic)|to production)\b/i,
    paths: /(^|\/)(dockerfile(\.[\w-]+)?|docker-compose[^/]*|jenkinsfile|\.gitlab-ci\.yml|terraform|helm|k8s|deploy)(\/|$)|(^|\/)\.github\/workflows\/|\.tf$/i,
  },
  {
    name: 'permissions', severe: false, gates: ['security_review'],
    keywords: /\b(permissions?|rbac|acl|access control|privileges?|sudo|iam|user roles?|role[- ]based)\b/i,
    paths: /(^|\/)(iam|rbac|permissions?|acl)(\/|\.|-|_|$)/i,
  },
];

const JOB_GATES: Partial<Record<Job, string>> = {
  fix: 'reproduction',
  improve: 'measured_baseline',
  ship: 'human_release_authority',
};

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function classifyRisk(input: RiskInput): RiskResult {
  const triggers: string[] = [];
  const gates: string[] = [];
  let size = input.requestedSize;

  for (const cat of CATEGORIES) {
    const hits: string[] = [];
    const m = input.text?.match(cat.keywords);
    if (m) hits.push(`${cat.name}: text mentions "${m[0].trim()}"`);
    for (const p of input.changedPaths ?? []) {
      if (cat.paths.test(normalizePath(p))) { hits.push(`${cat.name}: path ${normalizePath(p)}`); break; }
    }
    if (hits.length === 0) continue;
    triggers.push(...hits);
    gates.push(...cat.gates);
    size = raiseSize(size, input.requestedSize === 'spike' && !cat.severe ? 'feature' : 'product');
  }

  if (size === 'product') gates.unshift('product_plan_approval');
  const jobGate = input.job ? JOB_GATES[input.job] : undefined;
  if (jobGate) gates.push(jobGate);

  const result: RiskResult = { size, triggers, requiredGates: [...new Set(gates)] };
  if (size !== input.requestedSize) result.raisedFrom = input.requestedSize;
  return result;
}
