// Plain public URLs are not secrets; credentialed or token-carrying URLs still are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { scan } from './helpers.ts';

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
/** n distinct characters plus a forced digit: entropy is always log2(n + 1) or more. */
const rand = (n: number) => {
  const pool = [...ALNUM];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = randomBytes(1)[0]! % (i + 1);
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return `${pool.slice(0, n).join('')}7`;
};
const rules = (t: import('node:test').TestContext, text: string) => scan(t, { 'cfg.py': text }).findings.map((f) => f.ruleId);

test('does not flag a plain public URL', (t) => {
  for (const line of [
    'token_url = "https://oauth2.googleapis.com/token"',
    'auth_endpoint: https://login.microsoftonline.com/common/oauth2/v2.0/token',
    'AUTH_URL=http://auth.example.com/realms/main/protocol/openid-connect/token',
    "secret_manager_url = 'https://secretmanager.googleapis.com/v1/projects/demo-project-123/secrets'",
  ]) assert.deepEqual(rules(t, `${line}\n`), [], line);
});

test('still flags credentialed or token-carrying URLs', (t) => {
  for (const fmt of [
    (s: string) => `auth_url = "https://admin:${s}@db.example.com/main"`,
    (s: string) => `token_url = "https://api.example.com/cb?access_token=${s}"`,
    (s: string) => `auth_callback = "https://app.example.com/cb#token=${s}"`,
    (s: string) => `secret = "https://user@${s}.example.com"`,
  ]) {
    const line = fmt(rand(30));
    assert.ok(rules(t, `${line}\n`).includes('high-entropy-assignment'), line);
  }
});

test('still flags a capability URL whose secret is in a path segment (Slack, Discord, Telegram)', (t) => {
  for (const line of [
    `webhook_secret = "https://hooks.slack.com/services/T${rand(8).toUpperCase()}/B${rand(10).toUpperCase()}/${rand(24)}"`,
    `webhook_token = "https://discord.com/api/webhooks/${rand(18).replace(/\D/g, '1')}1234567/${rand(40)}-${rand(20)}"`,
    `bot_token_url = "https://api.telegram.org/bot${'7'.repeat(3)}${rand(6).replace(/\D/g, '4')}12:AA${rand(33)}/sendMessage"`,
  ]) assert.ok(rules(t, `${line}\n`).includes('high-entropy-assignment'), line.slice(0, 40));
});

test('still flags non-URL secrets', (t) => {
  assert.ok(rules(t, `token = "${rand(30)}"\n`).includes('high-entropy-assignment'));
});
