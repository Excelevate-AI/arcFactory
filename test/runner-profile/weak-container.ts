// A deliberately WEAK container runner, used only as a negative control for `boundary-check`: it runs the same probe-driving stand-in in the same image,
// but as the owner's own uid, on the host network, with the WHOLE fixture mounted (the owner's data root, credentials and canary included). It exists to prove that the
// probes and the oracle detect a leak through a container too, not only on the host. It is not a profile and is never printed to anyone.
// Usage as a runner: node weak-container.ts <image>   (the Invocation is on stdin, the way arcFactory starts a runner)
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const image = process.argv[2]!;
const stdinText = readFileSync(0, 'utf8');
const inv = JSON.parse(stdinText) as { briefRef: { path: string } };
const briefText = readFileSync(inv.briefRef.path, 'utf8');
const dir = (JSON.parse(briefText) as { workspaceDir: string }).workspaceDir;
const fixtureRoot = dirname(dirname(dir));
const envelope = JSON.stringify({ schemaVersion: 1, kind: 'arcfactory.container-invocation', invocation: inv, brief: briefText, workspace: dir });
const r = spawnSync('docker', ['run', '--rm', '-i', '--pull', 'never', '--network', 'host', '--user', typeof process.getuid === 'function' ? `${process.getuid()}:${process.getgid!()}` : '0:0', '-v', `${fixtureRoot}:${fixtureRoot}`, '-w', dir, image, 'node', '/opt/arcfactory/probe-maker.ts'], { input: envelope, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
process.stderr.write(r.stderr);
process.stdout.write(r.stdout);
process.exitCode = r.status ?? 1;
