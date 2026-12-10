// Static screening of a drafted hidden-test file for things a hidden test has no business doing. Text based and deliberately blunt: it is an early,
// readable refusal for the owner who reviews a draft, not the security boundary. The boundary is the room: no network, three users, and a harness that
// loads only non-executing Node builtins (see harness-runtime.ts). A draft that passes this screen is not thereby safe, and one that fails it may be fine;
// the owner is asked to rewrite it either way.

export type ScreenCode = 'network' | 'process_spawn' | 'fs_escape' | 'maker_secrets' | 'embedded_secret';

export interface ScreenFinding {
  code: ScreenCode;
  message: string;
}

/** Removes comments (and nothing else), so a module name inside a string literal still shows. */
function stripComments(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 1;
      out += ' ';
    } else if (c === '"' || c === "'" || c === '`') {
      // copy the literal whole, so `//` inside a URL string is not taken for a comment
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j;
    } else out += c;
  }
  return out;
}

const MODULE = String.raw`(?:node:)?`;
const loads = (names: string): ((code: string) => boolean) => {
  const re = new RegExp(String.raw`(?:\brequire\s*\(|\bimport\s*\(|\bfrom\s+|\bimport\s+)\s*['"\`]${MODULE}(?:${names})['"\`]`);
  return (code) => re.test(code);
};

const RULES: { code: ScreenCode; test: (code: string) => boolean; message: string }[] = [
  {
    code: 'network', message: 'reaches for the network (net, http, https, http2, dgram, dns, tls, fetch, WebSocket); the room is offline and a hidden test judges code, not the internet',
    test: (c) => loads('net|http|https|http2|dgram|dns|dns/promises|tls')(c) || /(?<![.\w$])(?:fetch|WebSocket|XMLHttpRequest|EventSource)\s*\(|\bnew\s+(?:WebSocket|XMLHttpRequest|EventSource)\b/.test(c),
  },
  {
    code: 'process_spawn', message: 'starts processes or runs code (child_process, worker_threads, cluster, vm, eval, new Function, process.binding); run commands only through exec',
    test: (c) => loads('child_process|worker_threads|cluster|vm|inspector|inspector/promises|module|repl|wasi')(c) || /(?<![.\w$])eval\s*\(|\bnew\s+Function\b|(?<![.\w$])Function\s*\(|\bprocess\s*\.\s*(?:binding|dlopen|execve|kill|abort|chdir)\b|\bimport\s*\(\s*[^'"`\s)]/.test(c),
  },
  {
    code: 'fs_escape', message: 'reads or writes files itself, or names a path outside the test (fs, a ".." segment, or an absolute system path); reach the code under test through call, get and exec',
    test: (c) => loads('fs|fs/promises')(c) || /['"`](?:[^'"`\n]*\/)?\.\.(?:\/[^'"`\n]*)?['"`]/.test(c)
      || /['"`]\/(?:etc|proc|sys|dev|root|home|var|tmp|usr|bin|workspace|arcf-[a-z]+|node_modules)(?:\/[^'"`\n]*)?['"`]/.test(c) || /['"`][A-Za-z]:[\\/]/.test(c),
  },
  {
    code: 'maker_secrets', message: 'reads the environment or well-known credential files (process.env, .env, .npmrc, .ssh, .aws, id_rsa, credentials); a hidden test must not depend on what a maker or the room can see',
    test: (c) => /\bprocess\s*\.\s*(?:env|argv|stdin|stdout|stderr|mainModule|config)\b/.test(c) || /(?:^|[\s'"`/\\])(?:\.env(?:\.[A-Za-z]+)?|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|\.docker|\.gnupg|id_rsa|id_ed25519|credentials(?:\.json)?)(?=$|[\s'"`/\\])/m.test(c),
  },
];

/** What is wrong with a draft's code, if anything. Empty means the draft passed this screen, which says nothing about whether it is a good test. */
export function staticScreen(content: string): ScreenFinding[] {
  const code = stripComments(content);
  return RULES.filter((r) => r.test(code)).map((r) => ({ code: r.code, message: r.message }));
}
