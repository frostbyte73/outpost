// Options of the commands inline-code.ts looks through; one outside these tables is reported, never guessed at

export const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  'env', 'xargs', 'nohup', 'time', 'sudo', 'command', 'nice', 'timeout', 'stdbuf', 'exec', 'builtin',
  'gnice', 'gtimeout', 'gstdbuf',
]);
// Homebrew installs GNU coreutils under a g prefix
const GNU_ALIASES: Record<string, string> = { gnice: 'nice', gtimeout: 'timeout', gstdbuf: 'stdbuf' };
export const SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// Their grammar isn't bash's, so a script under one is escalated rather than split
export const FOREIGN_SHELLS: ReadonlySet<string> = new Set(['tcsh', 'csh', 'fish', 'ksh93']);

interface OptTable {
  flags: string;
  valued: string;
  // Letters whose value is only ever the rest of their cluster
  attached?: string;
  long?: ReadonlySet<string>;
  longValued?: ReadonlySet<string>;
  // Long options taking only an attached `=value`
  longOptional?: ReadonlySet<string>;
  // Modes in which the wrapper runs no command
  noRun?: string;
  noRunLong?: ReadonlySet<string>;
  // Words the wrapper takes after its options, before the command
  operands?: number;
}

const HELP = new Set(['--help', '--version']);

// `sudo -k` still runs the command; --help, --version and `sudo -V` are read as flags so a command after them counts
const WRAPPER_OPTS: Record<string, OptTable> = {
  env: {
    flags: '0iv',
    valued: 'uCPa',
    long: new Set(['--ignore-environment', '--null', '--debug', '--list-signal-handling', ...HELP]),
    longValued: new Set(['--unset', '--chdir', '--argv0']),
    longOptional: new Set(['--block-signal', '--default-signal', '--ignore-signal']),
  },
  sudo: {
    flags: 'AbBEHiknNPSsV',
    valued: 'aCcDghpRrTtUu',
    long: new Set(['--askpass', '--background', '--bell', '--set-home', '--login', '--reset-timestamp', '--non-interactive', '--no-update', '--preserve-groups', '--stdin', '--shell', ...HELP]),
    longValued: new Set(['--user', '--group', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user', '--chdir', '--chroot', '--command-timeout', '--login-class', '--auth-type']),
    longOptional: new Set(['--preserve-env']),
    noRun: 'levK',
    noRunLong: new Set(['--list', '--edit', '--validate', '--remove-timestamp']),
  },
  xargs: {
    flags: '0oprtx',
    valued: 'IJLRSnPdEsa',
    attached: 'iel',
    long: new Set(['--null', '--open-tty', '--interactive', '--no-run-if-empty', '--verbose', '--exit', '--show-limits', ...HELP]),
    longValued: new Set(['--max-args', '--max-procs', '--delimiter', '--arg-file', '--max-chars', '--process-slot-var']),
    longOptional: new Set(['--replace', '--eof', '--max-lines']),
  },
  time: {
    flags: 'pvaqlhV',
    valued: 'fo',
    long: new Set(['--portability', '--verbose', '--append', '--quiet', ...HELP]),
    longValued: new Set(['--format', '--output']),
  },
  command: { flags: 'p', valued: '', noRun: 'vV' },
  nohup: { flags: '', valued: '', long: HELP },
  nice: { flags: '0123456789', valued: 'n', long: HELP, longValued: new Set(['--adjustment']) },
  timeout: {
    flags: 'fpv',
    valued: 'ks',
    operands: 1,
    long: new Set(['--foreground', '--preserve-status', '--verbose', ...HELP]),
    longValued: new Set(['--kill-after', '--signal']),
  },
  stdbuf: { flags: '', valued: 'ioe', long: HELP, longValued: new Set(['--input', '--output', '--error']) },
  exec: { flags: 'cl', valued: 'a' },
  builtin: { flags: '', valued: '' },
};

export type WrapperWalk =
  | { unaccounted: string }
  | { runsNothing: true }
  | { split: string; next: number }
  | { next: number; replace?: string; stdinShell?: true; assigned?: string[] };

// Walks the options of the wrapper at argv[at] up to the command it runs, at `next`
export function walkWrapper(argv: readonly string[], at: number, prog: string): WrapperWalk {
  const t = WRAPPER_OPTS[GNU_ALIASES[prog] ?? prog]!;
  const env = prog === 'env';
  // env and sudo set any NAME=value before the command, not just a shell identifier; sudo runs a word starting with `/` or `=`
  const assignment = (a: string) => a.includes('=') && (env || (prog === 'sudo' && a[0] !== '/' && a[0] !== '='));
  const xargs = prog === 'xargs';
  const split = (value: string | undefined, next: number) => ({ split: value ?? '', next });
  let replace: string | undefined;
  let shell = false;
  const assigned: string[] = [];
  let i = at + 1;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    // sudo's getopt ends its options at the first non-option, so a dash word after an assignment is the command
    if (!env && assigned.length && a.startsWith('-')) break;
    if (a === '--') { i++; break; }
    if (env && a === '-') continue;
    if (!a.startsWith('-') && assignment(a)) {
      // sudo sets `A+=1/gh` as a variable, where a shell would run it as a path; neither reading is safe to pick
      if (!env && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.slice(0, a.indexOf('=')))) return { unaccounted: `sudo assignment ${a}` };
      assigned.push(a);
      continue;
    }
    if (!a.startsWith('-') || a === '-') break;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      const value = eq < 0 ? undefined : a.slice(eq + 1);
      if (t.noRunLong?.has(name)) return { runsNothing: true };
      if (env && name === '--split-string') return value === undefined ? split(argv[i + 1], i + 2) : split(value, i + 1);
      if (xargs && name === '--replace') { replace = value ?? '{}'; continue; }
      if (value === undefined && t.long?.has(name)) {
        shell ||= name === '--shell' || name === '--login';
        continue;
      }
      if (t.longOptional?.has(name)) continue;
      if (t.longValued?.has(name)) {
        if (value === undefined) i++;
        continue;
      }
      return { unaccounted: `${prog} option ${name}` };
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j]!;
      const rest = a.slice(j + 1);
      if (t.noRun?.includes(c)) return { runsNothing: true };
      if (env && c === 'S') return rest ? split(rest, i + 1) : split(argv[i + 1], i + 2);
      if (t.flags.includes(c)) {
        shell ||= prog === 'sudo' && (c === 's' || c === 'i');
        continue;
      }
      if (t.attached?.includes(c)) {
        if (xargs && c === 'i') replace = rest || '{}';
        break;
      }
      if (t.valued.includes(c)) {
        if (xargs && (c === 'I' || c === 'J')) replace = rest || argv[i + 1];
        if (!rest) i++;
        break;
      }
      return { unaccounted: `${prog} option -${c}` };
    }
  }
  // GNU env takes every NAME=value operand before the command as an assignment, after `--` too
  if (env) while (i < argv.length && argv[i]!.includes('=')) assigned.push(argv[i++]!);
  i += t.operands ?? 0;
  if (shell && i >= argv.length) return { next: i, stdinShell: true };
  if (assigned.length) return { next: i, assigned };
  return replace ? { next: i, replace } : { next: i };
}

const SHELL_LONG = new Set([
  '--login', '--noprofile', '--norc', '--posix', '--restricted', '--verbose', '--noediting', '--debugger',
  '--dump-strings', '--dump-po-strings', '--pretty-print', '--no-rcs', '--no-globalrcs', '--interactive',
]);
const SHELL_LONG_VALUED = new Set(['--rcfile', '--init-file']);

export type ShellWalk =
  | { unaccounted: string }
  | { c: boolean; s: boolean; info: boolean; operandAt: number | undefined };

// A shell's own options: every o/O in a cluster takes the next word, and `-`/`--` end them. zsh accepts any setopt name.
export function walkShell(args: readonly string[], prog: string): ShellWalk {
  let c = false;
  let s = false;
  let info = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--' || a === '-') return { c, s, info, operandAt: i + 1 < args.length ? i + 1 : undefined };
    if (a.startsWith('--')) {
      if (SHELL_LONG_VALUED.has(a)) i++;
      else if (HELP.has(a)) info = true;
      else if (!SHELL_LONG.has(a)) return { unaccounted: `shell option ${a}` };
      continue;
    }
    if (/^[-+][A-Za-z]+$/.test(a)) {
      // zsh and ksh also take `-oname`, an option name attached to the o
      if ((prog === 'zsh' || prog === 'ksh') && /[oO][A-Za-z]/.test(a.slice(1))) return { unaccounted: `shell option ${a}` };
      // ksh93's -R takes a file
      if (prog === 'ksh' && a.includes('R')) return { unaccounted: `shell option ${a}` };
      if (a[0] === '-') {
        c ||= a.includes('c');
        s ||= a.includes('s');
      }
      i += a.replace(/[^oO]/g, '').length;
      continue;
    }
    // zsh reads digits as options too (`zsh -1c`), so an option word this can't read isn't the script
    if (/^[-+]/.test(a)) return { unaccounted: `shell option ${a}` };
    return { c, s, info, operandAt: i };
  }
  return { c, s, info, operandAt: undefined };
}

export type Lang = 'python' | 'node' | 'ruby' | 'perl';

export function langOf(prog: string): Lang | undefined {
  if (/^python(\d+(\.\d+)?)?$/.test(prog)) return 'python';
  if (prog === 'node' || prog === 'nodejs' || prog === 'bun' || prog === 'deno') return 'node';
  if (prog === 'ruby') return 'ruby';
  if (prog === 'perl') return 'perl';
  return undefined;
}

// Letters taking code, a value that may be the next argument, only an attached value, or none
const CODE_LETTERS: Record<Lang, string> = { python: 'c', node: 'ep', ruby: 'e', perl: 'eE' };
const VALUE_LETTERS: Record<Lang, string> = { python: 'WXQ', node: 'rC', ruby: 'IrEC', perl: 'IMm' };
const ATTACHED_LETTERS: Record<Lang, string> = { python: '', node: '', ruby: 'xFi', perl: 'ixCDF' };
// deno's -A and -q ride along, since deno and bun share node's tables
const FLAG_LETTERS: Record<Lang, string> = { python: 'bBdEhiIOPqRsSuvVx', node: 'hivcAq', ruby: 'acdhlnpsSUvwy', perl: 'acfghlnpsStTuUvVwWX' };
// A letter's own value that may follow it in the cluster before the cluster goes on (`ruby -W0e`, `ruby -Kue`)
const INLINE_VALUE: Partial<Record<Lang, Record<string, RegExp>>> = {
  ruby: { W: /^[0-2]?/, T: /^[0-9]*/, K: /^[\s\S]?/ },
};
// Letters followed by optional octal digits, after which the cluster goes on (`perl -0777ne`, `perl -l012e`)
const OCTAL_LETTERS: Record<Lang, string> = { python: '', node: '', ruby: '0', perl: '0l' };
const VALUED_LONG = new Set([
  '--require', '--import', '--loader', '--experimental-loader', '--input-type', '--check-hash-based-pycs', '--conditions',
  '--env-file', '--title', '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--watch-path',
  '--cpu-prof-dir', '--heap-prof-dir', '--trace-event-categories', '--trace-event-file-pattern', '--trace-require-module',
  '--experimental-default-type', '--experimental-config-file', '--experimental-policy',
  '--experimental-specifier-resolution', '--experimental-test-isolation', '--test-concurrency', '--test-timeout',
  '--test-shard', '--test-skip-pattern', '--env-file-if-exists', '--disable-warning', '--config', '--import-map',
  '--allow-fs-read', '--allow-fs-write', '--test-coverage-include', '--test-coverage-exclude', '--test-coverage-lines',
  '--test-coverage-branches', '--test-coverage-functions',
]);
// Module options whose value node loads as code; a data: URL is inline code the scan can't see
export const NODE_MODULE_OPTS = new Set(['--import', '--loader', '--experimental-loader', '--test-reporter', '--require', '--preload']);
// perl splices the module name into `use` verbatim but NUL-quotes an `=` value, which only a backslash
// (escaping the delimiter) or a brace (perls that used q{…}) can break out of; O.pm evals its value as code
const PERL_MODULE = /^-?(?:O(=[\w:,.-]*)?|(?!O=)[A-Za-z_]\w*(::\w+)*(=[^{}\\]*)?|v?\d+(\.\d+)*)$/;
// The no-code options `deno eval` takes before its code, listed by name; any other, such as --preload, loads
// code and is left unaccounted
const DENO_EVAL_OPT =
  /^(-p|--print|-q|--quiet|-A|--allow-all|-r|--reload(=\S+)?|--cached-only|--check(=\S+)?|--no-check(=\S+)?|--ext=\S+|--allow-[a-z-]+(=\S+)?|--deny-[a-z-]+(=\S+)?|--unstable(-[a-z-]+)?|--no-(config|lock|npm|remote|prompt)|--(inspect|inspect-brk|inspect-wait|node-modules-dir)(=\S+)?|--(location|v8-flags|seed|cert|env-file|config|lock|log-level)=\S+)$/;
const FLAG_LONG: Record<Lang, ReadonlySet<string>> = {
  python: new Set(['--help-env', '--help-xoptions', '--help-all']),
  // bun and deno share node's tables, so their common switches are here too
  node: new Set([
    '--inspect', '--inspect-brk', '--enable-source-maps', '--expose-gc', '--watch', '--check', '--interactive',
    '--preserve-symlinks', '--abort-on-uncaught-exception', '--throw-deprecation', '--pending-deprecation',
    '--frozen-intrinsics', '--cpu-prof', '--heap-prof', '--hot', '--smol', '--silent', '--test-only',
    '--watch-preserve-output', '--prof', '--jitless', '--openssl-legacy-provider', '--bun', '--quiet', '--reload',
    '--cached-only', '--lock', '--permission', '--test-force-exit', '--test-update-snapshots',
  ]),
  ruby: new Set(['--verbose', '--copyright', '--jit', '--yjit', '--disable-gems']),
  perl: new Set(),
};
// Prefixes node, V8 and deno use for boolean switches; the valued options among them are in VALUED_LONG, checked first
const NODE_FLAG_PREFIX = /^--(no-|experimental-|harmony|trace-|allow-|deny-|unstable)/;
// Flags with which an interpreter prints something and exits, or runs something other than stdin
const LANG_INFO: Record<Lang, ReadonlySet<string>> = {
  python: new Set(['--version', '-V', '--help', '-h']),
  node: new Set(['-v', '--version', '-h', '--help', '--test']),
  ruby: new Set(['-v', '--version', '-h', '--help']),
  perl: new Set(['-v', '--version', '-h', '--help']),
};

export type InterpWalk =
  | { unaccounted: string }
  | {
      code: string[];
      // Where each code string sits in argv, so the scan can ask whether the shell expanded it
      codeAt: number[];
      operand: string | undefined;
      operandAt?: number;
      info: boolean;
      // A REPL or debugger that reads stdin once the code or script has run
      interactive?: boolean;
      module?: { name: string; at: number };
    };

// perl splices a /…/, "…" or '…' -F value into `split(…)` verbatim, so only one plain delimited pattern is accounted for
const PERL_SPLIT = /^(["'/])(?:\\.|(?!\1)[^\\$@(){};`\s])*\1$/;

// An interpreter's options in order up to its script operand: the code handed inline, and any info flag before it
export function walkInterpreter(argv: readonly string[], lang: Lang, prog: string): InterpWalk {
  // deno's -r is --reload and its --env-file takes a value only with `=`; for node both take the next word
  const deno = prog === 'deno';
  const nodeItself = prog === 'node' || prog === 'nodejs';
  const code: string[] = [];
  const codeAt: number[] = [];
  let info = false;
  let interactive = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') return { code, codeAt, operand: argv[i + 1], operandAt: i + 1, info, interactive };
    // `deno eval <code>` (and node's own `eval` alias) takes its code as the next word
    if (lang === 'node' && a === 'eval') {
      let k = i + 1;
      while (argv[k] !== undefined && DENO_EVAL_OPT.test(argv[k]!)) k++;
      const next = argv[k];
      if (next?.startsWith('-')) return { unaccounted: `${prog} eval option ${next}` };
      return next === undefined
        ? { code, codeAt, operand: a, operandAt: i, info, interactive }
        : { code: [...code, next], codeAt: [...codeAt, k], operand: undefined, operandAt: k + 1, info, interactive };
    }
    if (a === '-' || !a.startsWith('-')) {
      // A repl takes --eval code or reads stdin; bun exec runs a Bun shell script, whose syntax isn't bash's
      if ((deno || prog === 'bun') && a === 'repl') return { unaccounted: `${prog} repl` };
      if (prog === 'bun' && a === 'exec') return { unaccounted: 'bun exec' };
      // `node inspect` runs the script under a debugger that reads stdin
      if (nodeItself && a === 'inspect') interactive = true;
      return { code, codeAt, operand: a, operandAt: i, info, interactive };
    }
    if (LANG_INFO[lang].has(a)) { info = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const raw = eq < 0 ? a : a.slice(0, eq);
      // node reads `_` and `-` in an option name alike
      const name = lang === 'node' ? `--${raw.slice(2).replace(/_/g, '-')}` : raw;
      // `node --run <script>` runs a package.json script, not a program on stdin
      if (lang === 'node' && name === '--run') return { code, codeAt, operand: undefined, info: true };
      if (lang === 'node' && (name === '--eval' || name === '--print')) {
        if (eq >= 0) {
          code.push(a.slice(eq + 1));
          codeAt.push(i);
        } else if (argv[i + 1] !== undefined && (name === '--eval' || !argv[i + 1]!.startsWith('-'))) {
          code.push(argv[++i]!);
          codeAt.push(i);
        }
        continue;
      }
      // node's URL parser drops control characters and spaces before reading the scheme
      const moduleValue = ((eq >= 0 ? a.slice(eq + 1) : argv[i + 1]) ?? '').replace(/[\u0000- ]/g, '');
      if (lang === 'node' && NODE_MODULE_OPTS.has(name) && /^data:/i.test(moduleValue)) {
        return { unaccounted: `node ${name} with a data: URL` };
      }
      if (nodeItself && name === '--interactive') interactive = true;
      if (eq >= 0 || FLAG_LONG[lang].has(name) || (deno && name === '--env-file')) continue;
      // bun's --config value is optional, so whether the next word is its value or the script can't be told
      if (prog === 'bun' && name === '--config') return { unaccounted: 'bun option --config' };
      if (VALUED_LONG.has(name) && (lang === 'node' || lang === 'python')) { i++; continue; }
      if (lang === 'node' && NODE_FLAG_PREFIX.test(name)) continue;
      if (lang === 'ruby' && /^--(enable|disable)-/.test(name)) continue;
      return { unaccounted: `${lang} option ${name}` };
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j]!;
      const rest = a.slice(j + 1);
      if (lang === 'python' && c === 'm') {
        const mod = rest ? { name: rest, at: i + 1 } : { name: argv[i + 1] ?? '', at: i + 2 };
        return { code, codeAt, operand: undefined, info: true, interactive, module: mod };
      }
      if (c === 'i' && (lang === 'python' || nodeItself)) interactive = true;
      if (OCTAL_LETTERS[lang].includes(c)) {
        if (lang === 'perl' && c === '0' && /^[xX]/.test(rest)) return { unaccounted: 'perl option -0x' };
        j += /^[0-7]*/.exec(rest)![0].length;
        continue;
      }
      const inline = INLINE_VALUE[lang]?.[c];
      if (inline) {
        if (lang === 'ruby' && c === 'W' && rest.startsWith(':')) break;
        j += inline.exec(rest)![0].length;
        continue;
      }
      // perl -d takes `:Module` attached, and is otherwise a flag
      if (lang === 'perl' && c === 'd') {
        if (!/^[:=]/.test(rest)) {
          interactive = true;
          continue;
        }
        if (!/^:[A-Za-z_]\w*(::\w+)*$/.test(rest)) return { unaccounted: `perl option -d${rest}` };
        break;
      }
      if (deno && c === 'r') continue;
      // deno's -c takes a config path; a word that could be a subcommand or an option instead is left unaccounted
      if (deno && c === 'c') {
        const value = argv[i + 1];
        if (rest || !value || !/^[\w./-]+$/.test(value) || value.startsWith('-') || value === 'eval' || value === 'repl') {
          return { unaccounted: 'deno option -c' };
        }
        // With a `-` in argv, reading the value as the operand keeps the stdin verdict
        if (argv.includes('-')) return { code, codeAt, operand: value, operandAt: i + 1, info, interactive };
        i++;
        break;
      }
      if (prog === 'bun' && c === 'c') return { unaccounted: 'bun option -c' };
      // perl splices a -M/-m value into the program as `use …;`, so only a value PERL_MODULE vouches for is accounted for
      if (lang === 'perl' && (c === 'M' || c === 'm') && !PERL_MODULE.test(rest || (argv[i + 1] ?? ''))) {
        return { unaccounted: `perl option -${c}` };
      }
      if (CODE_LETTERS[lang].includes(c)) {
        // CPython hands everything after -c to the script as sys.argv
        if (lang === 'python') {
          return { code: [...code, rest || (argv[i + 1] ?? '')], codeAt: [...codeAt, rest ? i : i + 1], operand: undefined, info, interactive };
        }
        // node takes its code only as the next argument, so `-pe` is two flags, and `-p` before a flag is one too
        if (lang === 'node' && (rest || (c === 'p' && argv[i + 1]?.startsWith('-')))) continue;
        if (lang !== 'node' && rest) code.push(rest);
        else if (lang !== 'node' || argv[i + 1] !== undefined) code.push(argv[++i] ?? '');
        else break;
        codeAt.push(i);
        break;
      }
      // perl reads a switch word's text after whitespace as more switches, so `-F: -e…` carries code
      if (lang === 'perl' && c === 'F' && (/\s/.test(rest) || (/^["'/]/.test(rest) && !PERL_SPLIT.test(rest)))) {
        return { unaccounted: 'perl option -F' };
      }
      if (ATTACHED_LETTERS[lang].includes(c)) break;
      if (VALUE_LETTERS[lang].includes(c)) {
        if (!rest) i++;
        break;
      }
      if (!FLAG_LETTERS[lang].includes(c)) return { unaccounted: `${lang} option -${c}` };
    }
  }
  return { code, codeAt, operand: undefined, info, interactive };
}
