#!/usr/bin/env node
// Launcher. Node >= 22.18 runs the TypeScript source directly; its type-stripping notice is not the user's concern.
const emit = process.emitWarning.bind(process);
process.emitWarning = (warning, ...rest) => {
  const text = typeof warning === 'string' ? warning : warning?.message ?? '';
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type ?? (typeof warning === 'object' ? warning?.name : undefined);
  if (type === 'ExperimentalWarning' && /type stripping/i.test(text)) return;
  return emit(warning, ...rest);
};

const { createInterface } = await import('node:readline');
const { main } = await import(new URL('../src/cli/main.ts', import.meta.url).href);

let lines;
const stdin = {
  readLine() {
    if (!lines) {
      const rl = createInterface({ input: process.stdin });
      const queue = [];
      const waiting = [];
      let ended = false;
      rl.on('line', (l) => (waiting.length ? waiting.shift()(l) : queue.push(l)));
      rl.on('close', () => { ended = true; for (const w of waiting.splice(0)) w(null); });
      lines = { next: () => (queue.length ? Promise.resolve(queue.shift()) : ended ? Promise.resolve(null) : new Promise((r) => waiting.push(r))), close: () => rl.close() };
    }
    return lines.next();
  },
};

const io = {
  cwd: process.cwd(),
  env: process.env,
  stdout: process.stdout,
  stderr: process.stderr,
  stdin,
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  clock: { now: () => new Date() },
  platform: process.platform,
};

process.exitCode = await main(process.argv.slice(2), io);
lines?.close();
