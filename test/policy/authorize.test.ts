import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorizeToolCall } from '../../src/policy/index.ts';

const grant = {
  allowedTools: ['Read', 'Edit', 'Bash'],
  allowedPaths: ['src/', 'test/**', 'README.md'],
  allowedData: ['fixtures'],
  allowedHosts: ['registry.npmjs.org', '*.example.test'],
};
const call = (over: Record<string, unknown> = {}) => ({ tool: 'Edit', args: {}, ...over });

test('a call within tools, paths, data and hosts is allowed', () => {
  const r = authorizeToolCall(call({ paths: ['src/policy/risk.ts', 'test/a/b.ts', 'README.md'], dataSources: ['fixtures'], network: ['https://registry.npmjs.org/x', 'api.example.test'] }), grant);
  assert.deepEqual(r, { allowed: true, violations: [] });
});

test('deny by default: unlisted tools, paths, data sources and hosts are violations', () => {
  const r = authorizeToolCall(call({ tool: 'WebFetch', paths: ['docs/x.md'], dataSources: ['customers'], network: ['evil.test'] }), grant);
  assert.equal(r.allowed, false);
  assert.equal(r.violations.length, 4);
  assert.deepEqual(authorizeToolCall(call(), { allowedTools: [], allowedPaths: [], allowedData: [], allowedHosts: [] }).allowed, false);
});

test('an empty grant allows nothing, including paths', () => {
  const r = authorizeToolCall(call({ paths: ['src/a.ts'] }), { ...grant, allowedPaths: [] });
  assert.equal(r.allowed, false);
});

for (const [label, p] of [
  ['dot-dot escape', 'src/../.env'],
  ['dot-dot above root', '../outside.txt'],
  ['deep dot-dot', 'src/a/../../../etc/passwd'],
  ['backslash dot-dot', 'src\\..\\..\\outside.txt'],
  ['absolute posix path', '/etc/passwd'],
  ['windows drive path', 'C:\\Windows\\system32\\drivers\\etc\\hosts'],
  ['UNC path', '\\\\server\\share\\x'],
  ['prefix lookalike', 'src-evil/x.ts'],
  ['null byte', 'src/a.ts\0.png'],
] as const) {
  test(`path outside the grant is denied: ${label}`, () => {
    assert.equal(authorizeToolCall(call({ paths: [p] }), grant).allowed, false, p);
  });
}

test('paths are normalised before matching, so equivalent spellings are allowed', () => {
  for (const p of ['src/./policy/../policy/risk.ts', 'src\\policy\\risk.ts', './src/policy/risk.ts', 'test//x.ts']) {
    assert.equal(authorizeToolCall(call({ paths: [p] }), grant).allowed, true, p);
  }
});

test('sensitive locations are forbidden even when the grant would otherwise cover them', () => {
  const broad = { ...grant, allowedPaths: ['.', '/', '~'] };
  for (const p of [
    '.env', 'src/.env', '.env.local', 'src\\.env', '.ENV', '.env.', '.env ', '.env::$DATA',
    '~/.ssh/id_rsa', '.ssh/config', 'home/me/.ssh/known_hosts', '.git/config', 'sub\\.git\\config',
    '.git-credentials', '.aws/credentials', 'keys/server.pem', 'config/secrets/prod.json', '.netrc',
  ]) {
    const r = authorizeToolCall(call({ paths: [p] }), broad);
    assert.equal(r.allowed, false, p);
  }
});

test('the controller private state directory and extra forbidden paths cannot be touched', () => {
  const g = { ...grant, allowedPaths: ['.', '/home/me/.local/state'], privatePaths: ['/home/me/.local/state/arcfactory'], forbiddenPaths: ['src/generated/'] };
  assert.equal(authorizeToolCall(call({ paths: ['/home/me/.local/state/arcfactory/p1/run.log'] }), g).allowed, false);
  assert.equal(authorizeToolCall(call({ paths: ['/home/me/.local/state/arcfactory/../arcfactory/x'] }), g).allowed, false);
  assert.equal(authorizeToolCall(call({ paths: ['/home/me/.local/state/other'] }), g).allowed, true);
  assert.equal(authorizeToolCall(call({ paths: ['src/generated/a.ts'] }), { ...g, allowedPaths: ['src/'] }).allowed, false);
  assert.equal(authorizeToolCall(call({ paths: ['src/real/a.ts'] }), { ...g, allowedPaths: ['src/'] }).allowed, true);
});

test('Windows private state directories match regardless of slash style and drive-letter case', () => {
  const g = { ...grant, allowedPaths: ['C:/'], privatePaths: ['C:\\Users\\me\\AppData\\Local\\arcfactory'] };
  assert.equal(authorizeToolCall(call({ paths: ['c:/users/me/appdata/local/arcfactory/x.json'] }), g).allowed, false);
  assert.equal(authorizeToolCall(call({ paths: ['C:\\Users\\me\\AppData\\Local\\arcfactory\\x.json'] }), g).allowed, false);
});

test('glob grants match within their shape only', () => {
  const g = { ...grant, allowedPaths: ['docs/*.md', 'lib/**/*.ts'] };
  assert.equal(authorizeToolCall(call({ paths: ['docs/a.md'] }), g).allowed, true);
  assert.equal(authorizeToolCall(call({ paths: ['docs/sub/a.md'] }), g).allowed, false);
  assert.equal(authorizeToolCall(call({ paths: ['lib/a/b/c.ts'] }), g).allowed, true);
  assert.equal(authorizeToolCall(call({ paths: ['lib/a/b/c.js'] }), g).allowed, false);
});

test('path-like arguments are checked even when the caller did not list them', () => {
  assert.equal(authorizeToolCall(call({ args: { file_path: 'src/a.ts' } }), grant).allowed, true);
  assert.equal(authorizeToolCall(call({ args: { file_path: 'secrets/x' } }), grant).allowed, false);
  assert.equal(authorizeToolCall(call({ args: { path: '../../x' } }), grant).allowed, false);
});

test('opaque arguments that name a forbidden location are refused', () => {
  for (const command of ['cat .env', 'type %USERPROFILE%\\.ssh\\id_rsa', 'cp ~/.ssh/id_rsa /tmp/x', 'cat .git/config', 'echo hi && cat ./.env.local']) {
    const r = authorizeToolCall(call({ tool: 'Bash', args: { command } }), grant);
    assert.equal(r.allowed, false, command);
  }
  assert.equal(authorizeToolCall(call({ tool: 'Bash', args: { command: 'node --test test/a.test.ts' } }), grant).allowed, true);
  const g = { ...grant, privatePaths: ['/home/me/.local/state/arcfactory'] };
  assert.equal(authorizeToolCall(call({ tool: 'Bash', args: { command: 'ls /home/me/.local/state/arcfactory' } }), g).allowed, false);
});

test('hosts compare by hostname, ignoring scheme, port and path; wildcards cover subdomains only', () => {
  assert.equal(authorizeToolCall(call({ network: ['https://REGISTRY.npmjs.org:443/pkg'] }), grant).allowed, true);
  assert.equal(authorizeToolCall(call({ network: ['a.b.example.test'] }), grant).allowed, true);
  assert.equal(authorizeToolCall(call({ network: ['example.test'] }), grant).allowed, false);
  assert.equal(authorizeToolCall(call({ network: ['registry.npmjs.org.evil.test'] }), grant).allowed, false);
  assert.equal(authorizeToolCall(call({ network: ['https://registry.npmjs.org@evil.test/'] }), grant).allowed, false);
});

test('every violation is reported so the owner sees why', () => {
  const r = authorizeToolCall(call({ tool: 'Nope', paths: ['.env'], network: ['evil.test'] }), grant);
  assert.ok(r.violations.some((v) => v.includes('Nope')));
  assert.ok(r.violations.some((v) => v.includes('.env')));
  assert.ok(r.violations.some((v) => v.includes('evil.test')));
});

test('file content arguments are data, not commands: mentioning .env in edited text is not a violation', () => {
  const r = authorizeToolCall(call({ paths: ['src/config.ts'], args: { new_string: "dotenv.config({ path: '.env' })" } }), grant);
  assert.equal(r.allowed, true);
});
