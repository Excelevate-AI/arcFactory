type Env = Record<string, string | undefined>;

/** The runtime's own configuration (API key, provider switches): the CLI cannot run without it, so it is never scrubbed. */
const RUNTIME_OWN = /^(?:ANTHROPIC_|CLAUDE_)/i;
/** Credential-bearing prefixes: cloud, forge and registry accounts. */
const CREDENTIAL_PREFIX = /^(?:GIT_|GITHUB_|GH_|GITLAB_|BITBUCKET_|AWS_|AZURE_|GCP_|GCLOUD_|NPM_|YARN_|PNPM_|NODE_AUTH|DOCKER_|KUBE|HF_|OPENAI_|HEROKU_|VERCEL_|NETLIFY_|SSH_|GPG_)/i;
/** Credential words anywhere in a name (DB_PASSWORD, MY_APP_SECRET, GOOGLE_APPLICATION_CREDENTIALS, SOME_API_KEY). */
const CREDENTIAL_WORD = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH|COOKIE|BEARER)(?:_|$)/i;

/** True for an environment variable name the role must not inherit. */
export function isScrubbed(name: string): boolean {
  if (RUNTIME_OWN.test(name)) return false;
  return CREDENTIAL_PREFIX.test(name) || CREDENTIAL_WORD.test(name);
}

/** `base` without credential-looking variables (git, cloud, forge, registry, tokens), then `overrides` on top (the owner's explicit choice). */
export function scrubEnv(base: Env, overrides: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && !isScrubbed(k)) out[k] = v;
  }
  return { ...out, ...overrides };
}
