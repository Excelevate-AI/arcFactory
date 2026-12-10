// A stand-in for the docker CLI, for the room driver tests. First argument: a state directory. It records every call in calls.jsonl, keeps containers
// and networks in state.json, and keeps each container's file system under fs/<name>/. Behaviour is switched by FAKE_* environment variables.
const fs = require('fs');
const path = require('path');
const [state, ...argv] = process.argv.slice(2);
const file = (n) => path.join(state, n);
const load = () => (fs.existsSync(file('state.json')) ? JSON.parse(fs.readFileSync(file('state.json'), 'utf8')) : { containers: {}, networks: {} });
const save = (s) => fs.writeFileSync(file('state.json'), JSON.stringify(s));
fs.appendFileSync(file('calls.jsonl'), JSON.stringify(argv) + '\n');
const fail = (msg, code = 1) => { process.stderr.write(msg + '\n'); process.exit(code); };
const verb = argv[0] === 'network' ? `network ${argv[1]}` : argv[0];
const failOn = process.env.FAKE_FAIL || '';
if (failOn && failOn.split(',').some((f) => f === verb || f === verb + ':once')) {
  const once = failOn.split(',').includes(verb + ':once');
  const marker = file('failed-' + verb.replace(' ', '-'));
  if (!once || !fs.existsSync(marker)) { if (once) fs.writeFileSync(marker, '1'); fail(`Error response from daemon: fake failure of ${verb}`); }
}
const labelsOf = (args) => args.flatMap((a, i) => (a === '--label' ? [args[i + 1]] : []));
const readStdin = () => new Promise((r) => { const c = []; process.stdin.on('data', (d) => c.push(d)).on('end', () => r(Buffer.concat(c))); });
const roomPath = (name, p) => path.join(state, 'fs', name, ...p.split('/').filter(Boolean));

(async () => {
  const s = load();
  switch (verb) {
    case 'create': {
      const name = argv[argv.indexOf('--name') + 1];
      s.containers[name] = { args: argv, labels: labelsOf(argv), running: false };
      fs.mkdirSync(path.join(state, 'fs', name), { recursive: true });
      save(s); process.stdout.write('id-' + name + '\n'); break;
    }
    case 'start': { if (!s.containers[argv[1]]) fail('Error: No such container: ' + argv[1]); s.containers[argv[1]].running = true; save(s); process.stdout.write(argv[1] + '\n'); break; }
    case 'network create': { const name = argv[argv.length - 1]; s.networks[name] = { labels: labelsOf(argv), args: argv }; save(s); process.stdout.write('net-' + name + '\n'); break; }
    case 'network connect': { if (!s.networks[argv[argv.length - 2]]) fail('Error: No such network'); break; }
    case 'network rm': { if (!s.networks[argv[2]]) fail('Error response from daemon: network ' + argv[2] + ' not found'); delete s.networks[argv[2]]; save(s); break; }
    case 'network ls': { const want = argv[argv.indexOf('--filter') + 1].replace('label=', ''); for (const [n, v] of Object.entries(s.networks)) if (v.labels.includes(want)) console.log(n); break; }
    case 'rm': { const n = argv[argv.length - 1]; if (!s.containers[n]) fail('Error response from daemon: No such container: ' + n); delete s.containers[n]; fs.rmSync(path.join(state, 'fs', n), { recursive: true, force: true }); save(s); break; }
    case 'ps': {
      const f = argv[argv.indexOf('--filter') + 1];
      if (f.startsWith('name=')) { const n = f.slice('name=^/'.length, -1); if (s.containers[n]) console.log('id-' + n); }
      else { const want = f.replace('label=', ''); for (const [n, v] of Object.entries(s.containers)) if (v.labels.includes(want)) console.log(n); }
      break;
    }
    case 'inspect': {
      const c = s.containers[argv[1]]; if (!c) fail('Error: No such object: ' + argv[1]);
      const a = c.args;
      const net = (a.find((x) => x.startsWith('--network=')) || '').slice(10);
      console.log(JSON.stringify([{ Mounts: [], Config: { Env: a.flatMap((x, i) => (x === '--env' ? [a[i + 1]] : [])) }, HostConfig: { Binds: null, NetworkMode: net, Privileged: false, CapDrop: a.includes('--cap-drop=ALL') ? ['ALL'] : [], SecurityOpt: a.filter((x) => x.startsWith('--security-opt=')).map((x) => x.slice(15)), ReadonlyRootfs: a.includes('--read-only'), PidsLimit: 256, Memory: 2147483648 } }]));
      break;
    }
    case 'cp': {
      const rest = argv.slice(1).filter((a) => a !== '-a');
      const [src, dest] = rest;
      const split = (x) => { const m = /^([A-Za-z0-9_.-]{2,}):(\/.*)$/.exec(x); return m && !/^[A-Za-z]:[\\/]/.test(x) ? { name: m[1], p: m[2] } : null; };
      const sc = split(src), dc = split(dest);
      if (dest === '-' && sc) { if (!s.containers[sc.name]) fail('No such container'); const p = roomPath(sc.name, sc.p); if (!fs.existsSync(p)) fail('Could not find the file ' + sc.p); process.stdout.write(fs.readFileSync(p)); break; }
      if (src === '-' && dc) {
        const body = await readStdin(); const dir = roomPath(dc.name, dc.p);
        // An existing destination directory is extracted into, as docker does; otherwise the archive is only kept.
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) { const r = require('node:child_process').spawnSync('tar', ['-xf', '-', '-C', dir], { input: body }); if (r.status !== 0) fail('fake docker: tar failed'); } else fs.writeFileSync(dir + '.stdin-tar', body);
        break;
      }
      if (dc && !sc) { if (!s.containers[dc.name]) fail('No such container'); const t = roomPath(dc.name, dc.p); fs.mkdirSync(path.dirname(t), { recursive: true }); fs.cpSync(src, t, { recursive: true }); break; }
      if (sc && !dc) { const p = roomPath(sc.name, sc.p); if (!fs.existsSync(p)) fail('Could not find the file ' + sc.p + ' in container ' + sc.name); fs.cpSync(p, dest, { recursive: true, verbatimSymlinks: true }); break; }
      fail('fake docker: unsupported cp'); break;
    }
    case 'exec': {
      const i = argv.findIndex((a, k) => k > 0 && !a.startsWith('-') && argv[k - 1] !== '-u' && argv[k - 1] !== '-w' && argv[k - 1] !== '--env');
      const name = argv[i]; const cmd = argv.slice(i + 1);
      if (!s.containers[name]) fail('Error response from daemon: No such container: ' + name);
      const mode = process.env.FAKE_EXEC || 'echo';
      const input = (await readStdin()).toString('utf8');
      if (cmd[0] === 'mkdir' && cmd[1] === '-p') { fs.mkdirSync(roomPath(name, cmd[2]), { recursive: true }); break; }
      if (mode === 'sleep') { setTimeout(() => {}, 60000); return; }
      if (mode === 'big') { process.stdout.write('x'.repeat(5000)); break; }
      if (mode === 'exit3') { process.stderr.write('boom\n'); process.exit(3); }
      process.stdout.write(JSON.stringify({ name, cmd, input, flags: argv.slice(1, i) }));
      break;
    }
    default: fail('fake docker: unknown verb ' + verb);
  }
})();
