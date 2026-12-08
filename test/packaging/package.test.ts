// What the package would ship and say about itself. The tarball itself is checked by `npm pack --dry-run --json` (docs/RELEASING.md) and by the
// release-draft workflow; these tests pin the metadata and the allowlist so a change cannot quietly widen or break either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const root = new URL('../../', import.meta.url);
// Windows checkouts may convert line endings (core.autocrlf); these checks are about content, not line endings.
const read = (rel: string): string => readFileSync(new URL(rel, root), 'utf8').replaceAll('\r\n', '\n');
const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;

test('package.json: Apache-2.0, deliberately private, no runtime dependencies, metadata from the real repository only', () => {
  assert.equal(pkg['license'], 'Apache-2.0');
  assert.equal(pkg['name'], 'arcfactory');
  assert.equal(pkg['private'], true, 'an accidental npm publish must fail until a maintainer flips this on purpose (docs/RELEASING.md)');
  assert.equal(pkg['dependencies'], undefined);
  assert.equal(pkg['optionalDependencies'], undefined);
  assert.equal(pkg['peerDependencies'], undefined);
  assert.equal(pkg['scripts'] !== undefined && Object.keys(pkg['scripts'] as object).some((k) => /^(pre|post)?(install|publish|prepare)$/.test(k)), false, 'no install or publish lifecycle script');
  assert.match(String(pkg['description']), /Alpha/);
  const repo = pkg['repository'] as { type: string; url: string };
  assert.equal(repo.type, 'git');
  assert.equal(repo.url, 'git+https://github.com/Excelevate-AI/arcFactory.git');
  assert.equal((pkg['bugs'] as { url: string }).url, 'https://github.com/Excelevate-AI/arcFactory/issues');
  assert.equal(pkg['homepage'], 'https://github.com/Excelevate-AI/arcFactory#readme');
  assert.ok(Array.isArray(pkg['keywords']) && (pkg['keywords'] as unknown[]).length > 0);
});

test('the files allowlist ships the runtime, the skill, the docs and the licence, and nothing else', () => {
  const files = pkg['files'] as string[];
  assert.deepEqual([...files].sort(), ['CHANGELOG.md', 'LICENSE', 'NOTICE', 'README.md', 'bin/', 'docs/', 'skills/', 'src/']);
  for (const f of files) assert.ok(existsSync(new URL(f, root)), `${f} is listed but missing`);
  for (const forbidden of ['test', 'scripts', '.github', 'demo', 'node_modules', '.env']) assert.ok(!files.some((f) => f.replace(/\/$/, '') === forbidden), `${forbidden} must not ship`);
  assert.equal(existsSync(new URL('.npmignore', root)), false, 'the allowlist is the one source of truth');
  assert.ok(existsSync(new URL('skills/arcfactory/SKILL.md', root)), '`arcfactory skill install` reads this file at run time');
  assert.equal((pkg['bin'] as Record<string, string>)['arcfactory'], 'bin/arcfactory.mjs');
});

test('src/ holds only TypeScript source: no fixture, key, log, environment file or generated output can ride along', () => {
  const stray: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(new URL(dir, root))) {
      const rel = `${dir}${name}`;
      if (statSync(new URL(rel, root)).isDirectory()) walk(`${rel}/`);
      else if (extname(name) !== '.ts') stray.push(rel);
    }
  };
  walk('src/');
  assert.deepEqual(stray, []);
});

test('LICENSE is the unmodified Apache License 2.0 text with only the copyright line filled in; NOTICE is ours and short', () => {
  const text = read('LICENSE');
  assert.match(text, /Copyright 2026 arcFactory contributors/);
  const canonical = text.replace('Copyright 2026 arcFactory contributors', 'Copyright [yyyy] [name of copyright owner]');
  assert.equal(createHash('sha256').update(canonical).digest('hex'), 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4');
  const notice = read('NOTICE');
  assert.match(notice, /^arcFactory\nCopyright 2026 arcFactory contributors\n/);
  assert.match(notice, /Apache License, Version 2\.0/);
  assert.ok(notice.split('\n').length <= 12);
});

test('the community files exist and say what the plan requires', () => {
  for (const f of ['CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'CHANGELOG.md', 'docs/RELEASING.md', '.github/pull_request_template.md', '.github/ISSUE_TEMPLATE/bug_report.md', '.github/ISSUE_TEMPLATE/feature_request.md', '.github/ISSUE_TEMPLATE/config.yml', 'docs/assets/pipeline.svg']) assert.ok(existsSync(new URL(f, root)), f);
  const contributing = read('CONTRIBUTING.md');
  assert.match(contributing, /GIT_DEFAULT_HASH=sha256/);
  assert.match(contributing, /autocrlf/);
  assert.match(contributing, /explicit `\.ts`/i);
  assert.match(contributing, /never possible from a UI or a network path|never be possible from a UI or a network path/);
  const security = read('SECURITY.md');
  assert.match(security, /private vulnerability reporting|security advisor/i);
  assert.match(security, /N8/);
  assert.match(security, /N9/);
  assert.match(security, /ADR-004/);
  const pr = read('.github/pull_request_template.md');
  for (const needle of ['npx tsc --noEmit', 'GIT_DEFAULT_HASH=sha256', 'autocrlf', 'TRACEABILITY', 'Gate 4', 'secret']) assert.ok(pr.includes(needle), needle);
  const pkgVersion = String(pkg['version']);
  assert.match(read('CHANGELOG.md'), new RegExp(`package\\.json says\\s+\`?${pkgVersion.replace(/\./g, '\\.')}`));
  const issueCfg = read('.github/ISSUE_TEMPLATE/config.yml');
  assert.match(issueCfg, /blank_issues_enabled: false/);
  assert.match(issueCfg, /security\/advisories\/new/);
});

test('the architecture figure is accessible and carries both colour schemes', () => {
  const svg = read('docs/assets/pipeline.svg');
  assert.match(svg, /role="img"/);
  assert.match(svg, /aria-labelledby="pl-title pl-desc"/);
  assert.match(svg, /<title id="pl-title">[^<]+<\/title>/);
  assert.match(svg, /<desc id="pl-desc">[^<]{80,}<\/desc>/);
  assert.match(svg, /prefers-color-scheme: dark/);
  assert.ok(!/<script|href=|xlink:href|<image|<foreignObject/i.test(svg), 'no script, link, embedded image or foreign content');
  assert.match(svg, /Gate 4 \(boundary\) is not met/);
});
