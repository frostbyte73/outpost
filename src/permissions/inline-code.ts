// Ported from frostbyte73/majula packages/policy/src/inline-code.ts; carry its fixes over.

import { splitShellClauses } from './shell-split.js';

export type CodeLang = 'python' | 'node' | 'ruby' | 'perl' | 'shell';

type Lang = Exclude<CodeLang, 'shell'>;

// What the caller's classifier says about a command found inside a wrapper or inline code
export interface WriteCheck {
  command(script: string): string | undefined;
  argv(argv: string[]): string | undefined;
}

export const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  'env', 'xargs', 'nohup', 'time', 'sudo', 'command',
]);

// Options of a COMMAND_WRAPPERS entry that take a value (the next word, or the rest of a short cluster)
const WRAPPER_VALUE_OPTS: Record<string, ReadonlySet<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-P', '-a', '--argv0']),
  sudo: new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U', '-D', '-R', '-T', '-c', '--user', '--group', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user', '--chdir', '--chroot', '--command-timeout', '--login-class']),
  xargs: new Set(['-I', '-J', '-L', '-R', '-S', '-n', '-P', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--max-chars', '--process-slot-var']),
  time: new Set(['-f', '-o', '--format', '--output']),
};
// Modes in which the wrapper runs no command: `command -v`, `sudo -l` (list), `-e` (sudoedit), `-v`, `-K`.
// `sudo -k` is not one: it drops cached credentials and then runs the command.
const NO_RUN_FLAGS: Record<string, { letters: string; long: readonly string[] }> = {
  command: { letters: 'vV', long: [] },
  sudo: { letters: 'levK', long: ['--list', '--edit', '--validate', '--remove-timestamp'] },
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Past this much inline code the patterns below would cost too much to run on the gate's hot path
const MAX_CODE = 4096;

// Letters taking code, a value that may be the next argument, or only an attached value (never the next argument)
const CODE_LETTERS: Record<Lang, string> = { python: 'c', node: 'ep', ruby: 'e', perl: 'eE' };
const VALUE_LETTERS: Record<Lang, string> = { python: 'WXmQ', node: 'r', ruby: 'IrEC', perl: 'IMm' };
const ATTACHED_LETTERS: Record<Lang, string> = { python: '', node: '', ruby: 'xWTKF', perl: 'ixCdD' };
const CODE_LONG = new Set(['--eval', '--print']);
const VALUED_LONG = new Set(['--require', '--import', '--loader', '--experimental-loader', '--input-type', '--check-hash-based-pycs', '--conditions', '--env-file', '--title']);
// Flags with which a shell or interpreter prints something and exits instead of reading a program
const SHELL_INFO = new Set(['--version', '--help']);
const LANG_INFO: Record<Lang, ReadonlySet<string>> = {
  python: new Set(['--version', '-V', '--help', '-h', '-m']),
  node: new Set(['-v', '--version', '-h', '--help', '--test']),
  ruby: new Set(['-v', '--version', '-h', '--help']),
  perl: new Set(['-v', '--version', '-h', '--help']),
};
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

// A write a clause hides behind a wrapper, `eval`, a shell's -c, inline code, or stdin; undefined when none is seen
export function hiddenExternal(argv: string[], check: WriteCheck): string | undefined {
  const peeled = peelWrappers(argv);
  if (peeled) {
    if ('script' in peeled) return check.command(peeled.script);
    return check.argv(peeled.argv) ?? (peeled.alt ? check.argv(peeled.alt) : undefined);
  }
  const prog = argv[0]?.split('/').pop() ?? '';
  if (prog === 'eval') return check.command(argv.slice(1).join(' '));
  if (argv[0] === 'source' || argv[0] === '.') return `${prog} runs a script in the shell`;
  const stdin = `${prog} reading its program from stdin`;
  if (SHELLS.has(prog)) {
    const opts = shellOpts(argv.slice(1));
    if (opts.c && opts.operand !== undefined) return opts.operand.includes(XARGS_OPERAND) ? stdin : check.command(opts.operand);
  }
  const inline = inlineCode(argv);
  if (inline) return inline.code.includes(XARGS_OPERAND) ? stdin : scanCode(inline.code, inline.lang, check);
  return readsStdin(argv) ? stdin : undefined;
}

// A shell's own options: every o/O in a cluster and --rcfile/--init-file take the next word, and `-`/`--` end them
function shellOpts(args: string[]): { c: boolean; s: boolean; info: boolean; operand: string | undefined } {
  let c = false;
  let s = false;
  let info = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--' || a === '-') return { c, s, info, operand: args[i + 1] };
    if (a === '--rcfile' || a === '--init-file') { i++; continue; }
    if (a.startsWith('--')) { info ||= SHELL_INFO.has(a); continue; }
    if (/^[-+][A-Za-z]+$/.test(a)) {
      if (a[0] === '-') {
        c ||= a.includes('c');
        s ||= a.includes('s');
      }
      i += a.replace(/[^oO]/g, '').length;
      continue;
    }
    return { c, s, info, operand: a };
  }
  return { c, s, info, operand: undefined };
}

type Peeled = { argv: string[]; alt?: string[] } | { script: string };

// xargs runs its command with operands read from stdin, so the peeled command gets one standing in for them,
// and a replace-string (-I/-i/--replace) in the command becomes the same stand-in
const XARGS_OPERAND = 'xargs-operand';

// The command under any leading assignments and COMMAND_WRAPPERS; undefined when there were none.
// `alt` is the command read with the first option of unknown arity taking the next word as its value.
function peelWrappers(argv: string[]): Peeled | undefined {
  let a = dropAssignments(argv);
  let peeled = a.length !== argv.length;
  for (;;) {
    const prog = a[0]?.split('/').pop() ?? '';
    if (!COMMAND_WRAPPERS.has(prog)) break;
    const rest = a.slice(1);
    if (runsNothing(rest, prog)) break;
    const inner = skipOpts(rest, prog);
    if ('script' in inner) return { script: inner.script };
    const fix = (cmd: string[]) => {
      const out = dropAssignments(cmd);
      if (prog !== 'xargs') return out;
      if (!out.length) return ['echo'];
      const r = inner.replace;
      return [...(r ? out.map((w) => w.split(r).join(XARGS_OPERAND)) : out), XARGS_OPERAND];
    };
    a = fix(inner.argv);
    peeled = true;
    if (inner.alt) return { argv: a, alt: fix(inner.alt) };
  }
  return peeled ? { argv: a } : undefined;
}

// A plain word stays bare, since the classifier's tables read raw words (`'push'` wouldn't match `push`)
function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

function dropAssignments(argv: string[]): string[] {
  let i = 0;
  while (i < argv.length && ASSIGNMENT.test(argv[i]!)) i++;
  return argv.slice(i);
}

function runsNothing(args: string[], prog: string): boolean {
  const modes = NO_RUN_FLAGS[prog];
  if (!modes) return false;
  const valued = WRAPPER_VALUE_OPTS[prog] ?? new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--' || !a.startsWith('-') || a === '-') return false;
    if (a.startsWith('--')) {
      if (modes.long.includes(a)) return true;
      if (!a.includes('=') && valued.has(a)) i++;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      if (modes.letters.includes(a[j]!)) return true;
      if (valued.has(`-${a[j]}`)) {
        if (j === a.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

type Walked = { script: string } | { argv: string[]; alt?: string[]; replace?: string };

// Walks a wrapper's own options (and their values) up to the command it runs. env's -S hands back the script it
// splits, with the words after it appended as env does. A long option the tables don't know may or may not take
// the next word, so the first one also yields `alt`, the reading where it does.
function skipOpts(args: string[], prog: string): Walked {
  const valued = WRAPPER_VALUE_OPTS[prog] ?? new Set<string>();
  const env = prog === 'env';
  const xargs = prog === 'xargs';
  const split = (value: string, from: number) => ({ script: [value, ...args.slice(from).map(shellQuote)].join(' ') });
  let replace: string | undefined;
  let altAt: number | undefined;
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === '--') { i++; break; }
    if (env && (a === '-' || ASSIGNMENT.test(a))) { i++; continue; }
    if (!a.startsWith('-') || a === '-') break;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      if (env && name === '--split-string') return eq < 0 ? split(args[i + 1] ?? '', i + 2) : split(a.slice(eq + 1), i + 1);
      if (xargs && name === '--replace') replace = eq < 0 ? '{}' : a.slice(eq + 1);
      else if (eq < 0 && valued.has(name)) { i += 2; continue; }
      else if (eq < 0 && altAt === undefined) altAt = i + 2;
      i++;
      continue;
    }
    let step = 1;
    for (let j = 1; j < a.length; j++) {
      const flag = `-${a[j]}`;
      const attached = a.slice(j + 1);
      if (env && flag === '-S') return attached ? split(attached, i + 1) : split(args[i + 1] ?? '', i + 2);
      if (xargs && flag === '-i') { replace = attached || '{}'; break; }
      if (valued.has(flag)) {
        const value = attached || args[i + 1];
        if (xargs && (flag === '-I' || flag === '-J')) replace = value;
        if (!attached) step = 2;
        break;
      }
    }
    i += step;
  }
  const alt = altAt !== undefined && altAt <= args.length ? skipOpts(args.slice(altAt), prog) : undefined;
  return {
    argv: args.slice(i),
    ...(alt && 'argv' in alt ? { alt: alt.argv } : {}),
    ...(replace ? { replace } : {}),
  };
}

function langOf(prog: string): Lang | undefined {
  if (/^python(\d+(\.\d+)?)?$/.test(prog)) return 'python';
  if (prog === 'node' || prog === 'nodejs' || prog === 'bun' || prog === 'deno') return 'node';
  if (prog === 'ruby') return 'ruby';
  if (prog === 'perl') return 'perl';
  return undefined;
}

// The code an interpreter is handed inline (`python3 -c`, `python3 -uc`, `node --eval=`, `perl -le`), every fragment joined
function inlineCode(argv: string[]): { code: string; lang: CodeLang } | undefined {
  const lang = langOf(argv[0]?.split('/').pop() ?? '');
  if (!lang) return undefined;
  if (argv[1] === 'eval' && lang === 'node' && argv[2] !== undefined) return { code: argv[2], lang };
  const code: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    const long = [...CODE_LONG].find((f) => a === f || a.startsWith(`${f}=`));
    if (long) {
      code.push(a === long ? (argv[++i] ?? '') : a.slice(long.length + 1));
      continue;
    }
    if (a.startsWith('--')) {
      if (VALUED_LONG.has(a)) i++;
      continue;
    }
    if (!/^-[A-Za-z0-9]/.test(a)) break;
    if (lang === 'python' && a === '-m') break;
    for (let j = 1; j < a.length; j++) {
      const c = a[j]!;
      if (CODE_LETTERS[lang].includes(c)) {
        // node takes its code only as the next argument, so `-pe` is two flags
        if (lang === 'node' && j < a.length - 1) continue;
        code.push(a.slice(j + 1) || (argv[++i] ?? ''));
        break;
      }
      if (ATTACHED_LETTERS[lang].includes(c)) break;
      if (VALUE_LETTERS[lang].includes(c)) {
        if (j === a.length - 1) i++;
        break;
      }
    }
  }
  return code.length ? { code: code.join('\n'), lang } : undefined;
}

// A shell or interpreter with no code argument and no script operand (or `-`) runs whatever arrives on stdin
function readsStdin(argv: string[]): boolean {
  const prog = argv[0]?.split('/').pop() ?? '';
  const args = argv.slice(1);
  if (SHELLS.has(prog)) {
    const opts = shellOpts(args);
    return !opts.info && !opts.c && (opts.operand === undefined || opts.s);
  }
  const lang = langOf(prog);
  if (!lang || args.some((a) => LANG_INFO[lang].has(a))) return false;
  return args.includes('-') || !args.some((a) => !a.startsWith('-'));
}

const HTTP_WRITES: RegExp[] = [
  /\b(requests|httpx|session|client|s)\.(post|put|patch|delete)\s*\(/i,
  /\brequests\.request\s*\(\s*['"](POST|PUT|PATCH|DELETE)/i,
  /\b(urlopen|Request)\s*\([^)]*\b(data\s*=|method\s*=\s*['"](POST|PUT|PATCH|DELETE))/i,
  /\baxios\.(post|put|patch|delete)\s*\(/,
  /\b(method)\s*:\s*['"`](POST|PUT|PATCH|DELETE)['"`]/i,
  /\bfetch\s*\([^)]*\bbody\s*:/,
  /Net::HTTP::(Post|Put|Patch|Delete)\b|Net::HTTP\.post\b|HTTParty\.(post|put|patch|delete)\b/,
  /HTTP::Request->new\(\s*['"](POST|PUT|PATCH|DELETE)|->(post|put)\s*\(/,
  /\b(urlopen|Request)\(\s*[^,()\s][^,()]*,\s*(?![A-Za-z_]\w*\s*=)/,
  /\.request\s*\(\s*['"](POST|PUT|PATCH|DELETE)['"]/i,
];
// With an HTTP client imported, any receiver's post/put/patch/delete is a write, whatever the session's name
const HTTP_CLIENT = /\b(requests|httpx|aiohttp|urllib3)\b/;
const HTTP_METHOD_CALL = /\.(post|put|patch|delete)\s*\(/;

// Code that builds what it runs: a decoder or an evaluator hides the real command from any scan
const OPAQUE: RegExp[] = [
  /b64decode|codecs\.decode|\bBuffer\.from\([^)]*base64|\batob\(|fromCharCode|unpack\(\s*['"]m/,
  /\bnew Function\s*\(|(?<![.\w])compile\s*\(|process\.(binding|dlopen)/,
];

// A process or socket API reached under a name the sink patterns can't follow
const UNFOLLOWED: Record<Lang, RegExp[]> = {
  python: [
    /\bfrom\s+(subprocess|pty|asyncio\.subprocess)\s+import\b/,
    /\bfrom\s+os\s+import\b[^\n]*\b(system|popen|exec\w*|spawn\w*)\b/,
    /\bfrom\s+asyncio\s+import\b[^\n]*create_subprocess/,
    /\bimport\s+(subprocess|pty|os)\s+as\b/,
    /__import__\s*\(|\bimportlib\b|\bgetattr\s*\(\s*(os|subprocess)\b|\bpty\.|create_subprocess_(exec|shell)/,
    /HTTPS?Connection[\s\S]*['"](POST|PUT|PATCH|DELETE)['"]/,
    /\bctypes\b|\bsys\.modules\s*\[/,
  ],
  node: [/\b(require|import)\s*\(\s*(?!(['"`])[^'"`$]*\2\s*\))/],
  ruby: [/\bopen\s*\(?\s*['"]\|/],
  perl: [/\bopen\s*\(?[^;]*['"]\s*(\|-?|-\|)\s*['"]|\bopen\s*\(?\s*\w+\s*,\s*['"]\s*\|/],
};
// child_process functions renamed on the way in (`{execSync: run}`, `{spawn as s}`, `cp['exec' + 'Sync']`)
// Neither bracket run crosses a `[`, so an unclosed `[+[+[+…` can't make it backtrack
const NODE_RENAMED = /\b(exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)\s*(:|\bas\b)|[\w)\]]\s*\[\s*['"`][^\][]*\]|\[[^\][+]*\+[^\][]*\]/;

interface Sink {
  re: RegExp;
  // How the call names its command: one shell string, or a program then an argv array
  form: 'shell' | 'argv';
}

const SINKS: Record<Lang, Sink[]> = {
  python: [
    { re: /\bsubprocess\.(run|call|check_call|check_output|Popen|getoutput|getstatusoutput)\s*\(/g, form: 'shell' },
    { re: /\bos\.(system|popen)\s*\(/g, form: 'shell' },
    { re: /\bos\.(exec|spawn)\w*\s*\(/g, form: 'argv' },
    { re: /\b(eval|exec)\s*\(/g, form: 'shell' },
  ],
  node: [
    { re: /\b(execSync|exec)\s*\(/g, form: 'shell' },
    { re: /\b(spawnSync|spawn|execFileSync|execFile|fork)\s*\(/g, form: 'argv' },
    { re: /\beval\s*\(/g, form: 'shell' },
  ],
  ruby: [
    { re: /(\bsystem|\bexec|\bspawn|IO\.popen|Open3\.\w+|%x)\s*\(?/g, form: 'shell' },
    { re: /\beval\b\s*\(?/g, form: 'shell' },
  ],
  perl: [
    { re: /(\bsystem|\bexec|\bqx)\s*\(?/g, form: 'shell' },
    { re: /\beval\b\s*\(?/g, form: 'shell' },
  ],
};

// Inline or script code: commands it runs are checked as clauses; HTTP writes and code it builds count as external
function scanCode(code: string, lang: CodeLang, check: WriteCheck): string | undefined {
  if (lang === 'shell') return scanShellScript(code, check);
  if (code.length > MAX_CODE) return `${lang} code too long to scan`;
  for (const re of HTTP_WRITES) if (re.test(code)) return `${lang} HTTP write`;
  if (HTTP_CLIENT.test(code) && HTTP_METHOD_CALL.test(code)) return `${lang} HTTP write`;
  for (const re of OPAQUE) if (re.test(code)) return `${lang} code that decodes or builds what it runs`;
  for (const re of UNFOLLOWED[lang]) if (re.test(code)) return `${lang} code reaching a process or network API by another name`;
  // Node runs commands only through child_process, so `re.exec(s)` elsewhere isn't a sink
  const childProcess = lang === 'node' && code.includes('child_process');
  if (childProcess && NODE_RENAMED.test(code)) return 'node code renaming a child_process function';
  const sinks = lang === 'node' && !childProcess ? SINKS.node.slice(2) : SINKS[lang];
  for (const sink of sinks) {
    for (const m of code.matchAll(sink.re)) {
      const hit = sinkExternal(code, m.index + m[0].length, sink.form, lang, m[0], check);
      if (hit) return hit;
    }
  }
  if (lang === 'ruby' || lang === 'perl') {
    for (const m of code.matchAll(/`([^`]*)`/g)) {
      if (/#\{|\$/.test(m[1]!)) return `${lang} backticks with a computed command`;
      const hit = check.command(m[1]!);
      if (hit) return hit;
    }
  }
  return undefined;
}

function sinkExternal(code: string, at: number, form: Sink['form'], lang: CodeLang, call: string, check: WriteCheck): string | undefined {
  const first = readArg(code, at);
  if (!first) return `${lang} ${call.trim()} with a computed command`;
  const isEval = /\beval\b/.test(call) || (lang === 'python' && /^exec\b/.test(call));
  if (isEval) return first.kind === 'string' ? scanCode(first.value[0]!, lang, check) : `${lang} eval of a computed value`;
  if (form === 'shell') return first.kind === 'string' ? check.command(first.value[0]!) : check.argv(first.value);
  if (first.kind === 'list') return check.argv(first.value);
  const second = code[skipWs(code, first.end)] === ',' ? readArg(code, skipWs(code, first.end) + 1) : undefined;
  if (code[skipWs(code, first.end)] === ',' && (!second || second.kind !== 'list')) return `${lang} ${call.trim()} with computed arguments`;
  return check.argv([first.value[0]!, ...(second ? second.value.slice(lang === 'python' ? 1 : 0) : [])]);
}

interface Arg { kind: 'string' | 'list'; value: string[]; end: number }

// A call's argument when spelled out whole (a literal or a list of them); a variable, `+` or format is undefined
function readArg(code: string, at: number): Arg | undefined {
  let i = skipWs(code, at);
  let arg: Arg | undefined;
  if (code[i] === '[') {
    const value: string[] = [];
    i = skipWs(code, i + 1);
    while (code[i] !== ']') {
      const lit = readLiteral(code, i);
      if (!lit) return undefined;
      value.push(lit.value);
      i = skipWs(code, lit.end);
      if (code[i] === ',') i = skipWs(code, i + 1);
      else if (code[i] !== ']') return undefined;
    }
    arg = { kind: 'list', value, end: i + 1 };
  } else {
    const lit = readLiteral(code, i);
    if (!lit) return undefined;
    arg = { kind: 'string', value: [lit.value], end: lit.end };
  }
  const next = code[skipWs(code, arg.end)];
  return next === undefined || next === ',' || next === ')' || next === ';' || next === '\n' ? arg : undefined;
}

function skipWs(code: string, i: number): number {
  while (i < code.length && /[ \t]/.test(code[i]!)) i++;
  return i;
}

// A plain string literal; f-strings, interpolated templates and Ruby/Perl interpolation are not plain
function readLiteral(code: string, i: number): { value: string; end: number } | undefined {
  let j = i;
  while (/[rbuRBU]/.test(code[j] ?? '')) j++;
  if (/[fF]/.test(code[j] ?? '')) return undefined;
  const q = code[j];
  if (q !== '"' && q !== "'" && q !== '`') return undefined;
  const triple = code.startsWith(q.repeat(3), j);
  const close = triple ? q.repeat(3) : q;
  let k = j + close.length;
  let value = '';
  while (k < code.length && !code.startsWith(close, k)) {
    if (code[k] === '\\' && k + 1 < code.length) { value += code[k + 1]; k += 2; continue; }
    value += code[k];
    k++;
  }
  if (k >= code.length) return undefined;
  if (q === '`' && value.includes('${')) return undefined;
  if (q === '"' && /#\{|\$[A-Za-z_{]/.test(value)) return undefined;
  return { value, end: k + close.length };
}

// A heredoc's delimiter is a word, not a number, which keeps `$((1 << 2))` from opening one
const HEREDOC = /(?<!<)<<-?\s*['"]?([A-Za-z_]\w*)['"]?/;

// A shell script, read whole or else line by line (skipping heredoc bodies), since heredocs defeat the splitter
function scanShellScript(code: string, check: WriteCheck): string | undefined {
  if (!HEREDOC.test(code) && splitShellClauses(code)) return check.command(code);
  let heredocEnd: string | undefined;
  for (const line of code.replace(/\\\n/g, ' ').split('\n')) {
    const t = line.trim();
    if (heredocEnd !== undefined) {
      if (t === heredocEnd) heredocEnd = undefined;
      continue;
    }
    heredocEnd = HEREDOC.exec(t)?.[1];
    if (!t || t.startsWith('#')) continue;
    const hit = splitShellClauses(t) ? check.command(t) : unsplittableLine(t, check);
    if (hit) return hit;
  }
  return undefined;
}

// A line opening a multi-line string (`gh pr create --body "…`) is judged by its words before the first quote
function unsplittableLine(line: string, check: WriteCheck): string | undefined {
  const quote = line.search(/['"]/);
  const words = (quote < 0 ? line : line.slice(0, quote)).trim().split(/\s+/).filter(Boolean);
  return words.length ? check.argv(words) : undefined;
}
