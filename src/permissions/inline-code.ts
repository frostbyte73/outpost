// Ported from frostbyte73/majula packages/policy/src/inline-code.ts; carry its fixes over.

import { splitShellClauses } from './shell-split.js';
import { GLOB_WORD, type ClauseWord } from './shell-safety.js';
import { COMMAND_WRAPPERS, FOREIGN_SHELLS, NODE_MODULE_OPTS, SHELLS, langOf, walkInterpreter, walkShell, walkWrapper, type Lang } from './command-opts.js';
import { isReplModule, isRunner, presenceHit, runnerReaches } from './inline-presence.js';

export type CodeLang = Lang | 'shell';
export type WordInfo = Omit<ClauseWord, 'text'>;

// What the caller's classifier says about a command found inside a wrapper or inline code
export interface WriteCheck {
  command(script: string): string | undefined;
  // `at` is where the words start in the argv being checked, or 'literal' for an exec list no shell expands
  argv(argv: string[], at?: number | 'literal'): string | undefined;
  // A command reached by peeling wrappers, which costs no nesting level; `replacedTail` marks xargs -I's stand-in last word
  peeled(argv: string[], replacedTail?: boolean): string | undefined;
  // How the shell running the checked argv treats its word k; guessed from the text when the quoting is lost
  word(k: number): WordInfo;
  // False when inline interpreter code is left to another reading of the same clause
  code: boolean;
  // The exact reading of a clause holding `\` and `"`, where the language reads a literal's escapes itself
  decodes?: boolean;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Only the shell parsing a clause takes NAME+=value; a wrapper or exec'd argv runs that word as a path
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// Past this much inline code the patterns below would cost too much to run on the gate's hot path
const MAX_CODE = 4096;
// A command word the shell computes at run time, so no table can say what it runs
export const COMPUTED_WORD = /^["']?[$`]/;
// Programs whose verdict hangs on a subcommand word, which xargs may read from stdin
const SUBCOMMAND_DISPATCHERS = new Set(['git', 'gh', 'npm', 'yarn', 'pnpm', 'docker', 'kubectl', 'helm', 'terraform']);
const GH_OPERAND_SUBCOMMANDS = new Set(['api', 'browse', 'search']);
// The shell will still change what the word says: an expansion, a glob, or a `$'…'` string
const computes = (w: WordInfo) => w.expands || w.globs || w.lead;
// It may become zero words or several
const shifts = (w: WordInfo) => w.unquoted || w.splat || w.globs;
const SUBCOMMAND_WORD = /^[A-Za-z][A-Za-z0-9_-]*$/;
const POSITIONAL_REF = /\$[@*]|\$\{?[0-9]/;
const DATA_URL = /^[\u0000- ]*data:/i;
const PIPE_OPERAND = /^\s*\||\|\s*$/;
const UNACCOUNTED = "the parser can't account for";

// A write a clause hides behind a wrapper, `eval`, a shell's -c, inline code, or stdin; undefined when none is seen
export function hiddenExternal(argv: string[], check: WriteCheck): string | undefined {
  const peeled = peelWrappers(argv, (k) => shifts(check.word(k)));
  if (peeled) {
    if ('hit' in peeled) return peeled.hit;
    if ('script' in peeled) return check.command(peeled.script);
    const cmd = peeled.argv[0] ?? '';
    if (COMPUTED_WORD.test(cmd) || GLOB_WORD.test(cmd)) return 'command computed at run time';
    return check.peeled(peeled.argv, peeled.replacedTail);
  }
  const prog = baseName(argv[0]);
  if (SUBCOMMAND_DISPATCHERS.has(prog)) {
    const computed = (k: number) => k < argv.length && computes(check.word(k));
    const slots = subcommandSlots(argv, (k) => shifts(check.word(k)));
    // gh's verdict is a pair (`pr merge`), but api, browse and search take an operand there
    if (slots.some((k) => computed(k) || (prog === 'gh' && !GH_OPERAND_SUBCOMMANDS.has(argv[k]!) && computed(k + 1)))) return 'subcommand the shell expands';
  }
  if (prog === 'eval') {
    if (argv.slice(1).some((_, k) => computes(check.word(k + 1)))) return 'eval of a word the shell expands';
    return check.command(argv.slice(1).join(' '));
  }
  if (argv[0] === 'source' || argv[0] === '.') return `${prog} runs a script in the shell`;
  if (FOREIGN_SHELLS.has(prog)) return `${prog} script ${UNACCOUNTED}`;
  if (DECLARATIONS.has(argv[0] ?? '')) return declarationHit(argv.slice(1));
  if (prog === 'find') return findExecHit(argv, check);
  const stdin = `${prog} reading its program from stdin`;
  if (SHELLS.has(prog)) {
    const args = argv.slice(1);
    const opts = walkShell(args, prog);
    if ('unaccounted' in opts) return `${opts.unaccounted} ${UNACCOUNTED}`;
    if (opts.c && opts.operandAt !== undefined) {
      const script = args[opts.operandAt]!;
      if (script.includes(XARGS_OPERAND)) return stdin;
      // Words after the script become its $0, $1…, so a script reading them runs a command the scan can't see
      if (opts.operandAt < args.length - 1 && POSITIONAL_REF.test(script)) return `${prog} -c script taking its command from its arguments`;
      if (computes(check.word(1 + opts.operandAt))) return `${prog} -c script the outer shell expands`;
      return check.command(script);
    }
    return !opts.info && !opts.c && (opts.operandAt === undefined || opts.s) ? stdin : undefined;
  }
  const lang = langOf(prog);
  if (!lang || !check.code) return undefined;
  const walk = walkInterpreter(argv, lang, prog);
  if ('unaccounted' in walk) return `${walk.unaccounted} ${UNACCOUNTED}`;
  if (lang === 'node' && argv.slice(1).some((w) => DATA_URL.test(w))) return `${prog} loading a data: URL`;
  if (walk.interactive) return stdin;
  if (walk.module && isReplModule(walk.module.name)) return stdin;
  if (walk.module && runnerReaches(walk.module.name, argv.slice(walk.module.at))) return `timeit or a REPL reached through ${walk.module.name}`;
  if (walk.module?.name === 'timeit') {
    const words = argv.slice(walk.module.at);
    if (words.includes(XARGS_OPERAND)) return stdin;
    const literal = argv.every((_, j) => !computes(check.word(j)));
    return scanCode(timeitProgram(words), 'python', check, literal) ?? scanCode(words.join('\n'), 'python', check, literal);
  }
  const operands = argv.slice(walk.operandAt ?? argv.length);
  // xargs may hand a perl <> loop or a deno/bun subcommand its script words from stdin
  if ((lang === 'perl' && operands.includes(XARGS_OPERAND)) || (lang === 'node' && argv.includes(XARGS_OPERAND))) return stdin;
  // perl's <> 2-arg-opens each operand, so `|cmd` or `cmd|` runs a command
  if (lang === 'perl' && operands.some((w) => PIPE_OPERAND.test(w))) return 'perl reading a pipe operand';
  if (walk.code.length) {
    const code = walk.code.join('\n');
    // An expanded word may be the code or an option that loads more; only python stops reading options at its code
    const end = lang === 'python' ? Math.max(...walk.codeAt) + 1 : argv.length;
    const literal = argv.slice(0, end).every((_, j) => !computes(check.word(j)));
    return code.includes(XARGS_OPERAND) ? stdin : scanCode(code, lang, check, literal);
  }
  return !walk.info && (walk.operand === undefined || argv.includes('-')) ? stdin : undefined;
}

const TIMEIT_VALUED = ['number', 'setup', 'repeat', 'unit'];
const TIMEIT_LONG = [...TIMEIT_VALUED, 'time', 'clock', 'process', 'verbose', 'help'];

// The setup and statements timeit runs, read with its getopt spec (3.9-3.11's letters, a superset of later ones)
function timeitProgram(words: readonly string[]): string {
  const setup: string[] = [];
  let i = 0;
  options: for (; i < words.length; i++) {
    const w = words[i]!;
    if (w === '--') {
      i++;
      break;
    }
    if (!w.startsWith('-') || w === '-') break;
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = w.slice(2, eq < 0 ? undefined : eq);
      const matches = TIMEIT_LONG.filter((o) => o.startsWith(name));
      const opt = matches.includes(name) ? name : matches.length === 1 ? matches[0]! : undefined;
      if (!opt) break;
      if (TIMEIT_VALUED.includes(opt)) {
        const value = eq < 0 ? (words[++i] ?? '') : w.slice(eq + 1);
        if (opt === 'setup') setup.push(value);
      }
      continue;
    }
    for (let j = 1; j < w.length; j++) {
      const c = w[j]!;
      if ('nusr'.includes(c)) {
        const value = w.slice(j + 1) || (words[++i] ?? '');
        if (c === 's') setup.push(value);
        continue options;
      }
      if (!'tcpvh'.includes(c)) break options;
    }
  }
  return [...setup, ...words.slice(i)].join('\n');
}

type Peeled = { argv: string[]; replacedTail?: true } | { script: string; split: string[]; words: string[] } | { hit: string };

// xargs runs its command with operands read from stdin, so the peeled command gets one standing in for them,
// and a replace-string (-I/-i/--replace) in the command becomes the same stand-in
export const XARGS_OPERAND = 'xargs-operand';

// The command under any leading assignments and COMMAND_WRAPPERS, peeled in one pass; undefined when there were none
function peelWrappers(argv: string[], mayShift?: (k: number) => boolean): Peeled | undefined {
  const lead = skipAssignments(argv, 0);
  if (lead.hit) return { hit: lead.hit };
  let i = lead.next;
  let peeled = i > 0;
  let xargsAt: number | undefined;
  let replace: string | undefined;
  while (i < argv.length && COMMAND_WRAPPERS.has(baseName(argv[i]))) {
    const prog = baseName(argv[i]);
    // The outer xargs appends stdin words to the inner one's argv, so its command can come from stdin
    if (prog === 'xargs' && xargsAt !== undefined) return { hit: 'xargs under xargs' };
    const w = walkWrapper(argv, i, prog);
    if ('unaccounted' in w) return { hit: `${w.unaccounted} ${UNACCOUNTED}` };
    if ('runsNothing' in w) break;
    if ('split' in w) {
      if (xargsAt !== undefined) return { hit: 'env -S under xargs taking its command from stdin' };
      // env -S reads `#` comments, `\_`-style escapes and `${VAR}` expansions the shell doesn't
      if (/[#\\$`]/.test(w.split)) return { hit: `env -S string ${UNACCOUNTED}` };
      // shellQuote would turn a word the shell already expanded back into a literal, quoted or split
      if (argv.slice(w.next).some((x) => /[$`]/.test(x))) return { hit: 'env -S with an expanded word after its string' };
      // env -S splits its string into env's own arguments, options included
      const split = w.split.split(/\s+/).filter(Boolean);
      return {
        script: ['env', w.split, ...argv.slice(w.next).map(shellQuote)].join(' '),
        split,
        words: ['env', ...split, ...argv.slice(w.next)],
      };
    }
    if (w.stdinShell) return { hit: `${prog} shell reading its program from stdin` };
    if (prog === 'xargs') {
      xargsAt = w.next;
      replace = w.replace;
    }
    for (const a of w.assigned ?? []) {
      const hit = operandAssignmentHit(a);
      if (hit) return { hit };
    }
    const after = skipAssignments(argv, w.next);
    if (after.hit) return { hit: after.hit };
    i = after.next;
    peeled = true;
  }
  if (!peeled) return undefined;
  const at = i;
  return xargsAt === undefined
    ? { argv: argv.slice(i) }
    : xargsCommand(argv.slice(xargsAt), argv.slice(i), replace, mayShift && ((k) => mayShift(at + k)));
}

// The command a clause runs under its assignments and wrappers, or the script env -S runs; undefined on a hit
export function peelToCommand(argv: string[]): { argv: string[] } | { script: string } | undefined {
  const p = peelWrappers(argv);
  if (!p) return { argv };
  if ('hit' in p) return undefined;
  return 'script' in p ? { script: p.script } : { argv: p.argv };
}

// `tail` is everything after xargs' own options, `cmd` the command left once any wrappers in it are peeled
function xargsCommand(tail: string[], cmd: string[], replace: string | undefined, mayShift?: (k: number) => boolean): Peeled {
  if (!cmd.length) return tail.length ? { hit: 'xargs reading the command under its wrappers from stdin' } : { argv: ['echo'] };
  const words = replace === undefined ? [...cmd, XARGS_OPERAND] : cmd.map((w) => w.split(replace).join(XARGS_OPERAND));
  if (feedsOptions(words)) return { hit: 'interpreter options xargs reads from stdin' };
  if (replace !== undefined) {
    const inWord = (w: string, k: number) => w.includes(replace) && (k === 0 || SUBCOMMAND_WORD.test(w));
    if (tail.some(inWord) || inWord(cmd[0]!, 0)) return { hit: 'xargs replace-string inside the command or a subcommand word' };
    if (subcommandFromInput(words, mayShift)) return { hit: 'a subcommand xargs reads from stdin' };
    return { argv: [...words, XARGS_OPERAND], replacedTail: true };
  }
  if (SUBCOMMAND_DISPATCHERS.has(baseName(cmd[0]))) {
    if (subcommandSlots(cmd, mayShift).includes(cmd.length) || cmd.slice(1).every((w) => w.startsWith('-'))) return { hit: 'a subcommand xargs reads from stdin' };
  }
  return { argv: [...cmd, XARGS_OPERAND] };
}

// An interpreter or shell reads xargs' stdin words as its own options when no code or script comes before them
function feedsOptions(cmd: string[]): boolean {
  const fed = (w: string | undefined) => w === undefined || w.includes(XARGS_OPERAND);
  const prog = baseName(cmd[0]);
  if (SHELLS.has(prog)) {
    const args = cmd.slice(1);
    const w = walkShell(args, prog);
    return 'unaccounted' in w || fed(w.operandAt === undefined ? undefined : args[w.operandAt]);
  }
  const lang = langOf(prog);
  if (!lang) return false;
  const w = walkInterpreter(cmd, lang, prog);
  if ('unaccounted' in w) return true;
  // Only python's -c ends option parsing; ruby and perl read more switches after -e
  if (w.code.length) return lang !== 'python' || w.code.some(fed);
  // A runner's own options aren't modelled, so stdin anywhere among its words may supply -m or --module
  if (w.module) return fed(w.module.name) || (isRunner(w.module.name) && cmd.slice(w.module.at).some((x) => fed(x)));
  // ruby -v turns on verbose mode and goes on parsing, unlike the info flags that exit
  if (w.info && lang !== 'ruby') return false;
  return fed(w.operand);
}

function baseName(word: string | undefined): string {
  return word?.split('/').pop() ?? '';
}

// A plain word stays bare, since the classifier's tables read raw words (`'push'` wouldn't match `push`)
function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

function skipAssignments(argv: string[], from: number, assignment = ASSIGNMENT): { next: number; hit?: string } {
  let i = from;
  for (; i < argv.length && assignment.test(argv[i]!); i++) {
    const hit = assignmentHit(argv[i]!);
    if (hit) return { next: i, hit };
  }
  return { next: i };
}

// A clause's own leading assignments, which the shell takes with NAME+=value too
export function leadingAssignments(argv: string[]): { next: number; hit?: string } {
  return skipAssignments(argv, 0, SHELL_ASSIGNMENT);
}

// Builtins whose NAME=value operands set variables a later command inherits
const DECLARATIONS = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);

function declarationHit(words: string[]): string | undefined {
  for (const w of words) {
    if (w.startsWith('-') || !w.includes('=')) continue;
    const hit = operandAssignmentHit(w);
    if (hit) return hit;
  }
  return undefined;
}

// An assignment passed as an ordinary word, whose name the shell expands and globs too (`NODE_OPTION{S,}=…`)
function operandAssignmentHit(word: string): string | undefined {
  return /[{$`*?[]/.test(word.slice(0, word.indexOf('='))) ? `assignment name ${UNACCOUNTED}` : assignmentHit(word);
}

export const FIND_EXEC: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir']);

// Every exec primary is checked, since one may be another primary's operand (`-name -exec`) and a real one follows
function findExecHit(argv: string[], check: WriteCheck): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    if (!FIND_EXEC.has(argv[i]!)) continue;
    let end = i + 1;
    // find ends the command at `;`, or at `+` only right after `{}`
    while (end < argv.length && argv[end] !== ';' && !(argv[end] === '+' && argv[end - 1] === '{}')) end++;
    const cmd = argv.slice(i + 1, end);
    const at = i + 1;
    const cmdShift = (k: number) => shifts(check.word(at + k));
    const peeled = peelWrappers(cmd, cmdShift);
    if (peeled && 'script' in peeled) {
      const hit = splitStringHit(peeled);
      if (hit) return hit;
    }
    const run = peeled && 'argv' in peeled ? peeled.argv : cmd;
    const word = run[0];
    if (word !== undefined && fromInput(word)) return 'find running a command taken from its input';
    if (subcommandFromInput(run, peeled ? undefined : cmdShift)) return 'find running a subcommand taken from its input';
    const hit = cmd.length ? check.argv(cmd, i + 1) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

// find fills a {} into env -S's string before env splits it, so the path it fills in may become several words
function splitStringHit(peeled: { split: string[]; words: string[] }): string | undefined {
  if (peeled.split.some(fromInput)) return 'env -S string find fills in';
  // env strips the quotes this split keeps, so the command it names can't be read here
  if (peeled.split.some((w) => /['"]/.test(w)) && peeled.words.some(fromInput)) return 'env -S string with quoting before a word find fills in';
  const inner = peelWrappers(peeled.words);
  if (inner && 'hit' in inner) return inner.hit;
  if (inner && 'script' in inner) return splitStringHit(inner);
  const run = inner && 'argv' in inner ? inner.argv : peeled.words;
  if (run[0] !== undefined && fromInput(run[0])) return 'find running a command taken from its input';
  return subcommandFromInput(run) ? 'find running a subcommand taken from its input' : undefined;
}

function fromInput(word: string): boolean {
  return word.includes('{}') || word.includes(XARGS_OPERAND);
}

// A dispatcher's global options, split by whether they take the next word; any other option may or may not
type DispatcherOpts = { valued: ReadonlySet<string>; flags: ReadonlySet<string>; argsAfterDashDash?: true; cobra?: true };
const DISPATCHER_OPTS: Record<string, DispatcherOpts> = {
  git: {
    valued: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']),
    flags: new Set(['--no-pager', '-p', '--paginate', '-P', '--bare', '--no-replace-objects', '--literal-pathspecs',
      '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-advice']),
  },
  npm: { valued: new Set(['--prefix', '--userconfig', '--cache', '--registry', '-w', '--workspace']), flags: new Set(['-g', '--global', '-s', '--silent', '-q', '--quiet', '--json', '--no-color']) },
  yarn: { valued: new Set(['--cwd']), flags: new Set(['-s', '--silent', '--verbose']) },
  pnpm: { valued: new Set(['-C', '--dir', '--filter', '-F']), flags: new Set(['-r', '--recursive', '-s', '--silent', '-w', '--workspace-root']) },
  gh: { valued: new Set(), flags: new Set(), cobra: true },
  docker: {
    valued: new Set(['-H', '--host', '-c', '--context', '--config', '-l', '--log-level', '--tlscert', '--tlskey', '--tlscacert']),
    flags: new Set(['-D', '--debug', '--tls', '--tlsverify']),
  },
  kubectl: {
    valued: new Set(['-n', '--namespace', '--context', '--kubeconfig', '-s', '--server', '--cluster', '--user', '--as', '--request-timeout', '-v']),
    flags: new Set(['--insecure-skip-tls-verify']),
    cobra: true,
  },
  helm: { valued: new Set(['-n', '--namespace', '--kube-context', '--kubeconfig']), flags: new Set(['--debug']), cobra: true },
};

// Quoting is lost here, so any expansion or glob syntax may shift
const textMayShift = (w: string) => /[$`]/.test(w) || GLOB_WORD.test(w);

// Every index a dispatcher's subcommand may sit at, following both readings of each unknown option or shifting word; cmd.length means none is given
function subcommandSlots(cmd: string[], mayShift = (k: number) => textMayShift(cmd[k]!), from = 1, opts: DispatcherOpts | undefined = DISPATCHER_OPTS[baseName(cmd[0])]): number[] {
  const seen = new Set<number>();
  const slots = new Set<number>();
  const todo = [from];
  while (todo.length) {
    const i = todo.pop()!;
    if (seen.has(i)) continue;
    seen.add(i);
    const w = cmd[i];
    if (w === undefined) slots.add(cmd.length);
    else if (w === '--') { if (!opts?.argsAfterDashDash) slots.add(Math.min(i + 1, cmd.length)); }
    // An expansion there may be empty, an option or several words, so the words after it may hold the subcommand too
    else if (mayShift(i)) { slots.add(i); todo.push(i + 1, i + 2); }
    // cobra drops an empty word and a lone `-` before it picks the subcommand
    else if (opts?.cobra && (w === '' || w === '-')) { slots.add(i); todo.push(i + 1); }
    else if (!w.startsWith('-') || w === '-') slots.add(i);
    else if (opts?.valued.has(w)) todo.push(i + 1 < cmd.length && mayShift(i + 1) ? i + 1 : i + 2);
    // `--git-dir={}`, `-chdir={}` and `-C{}` carry their value in the word
    else if (opts?.flags.has(w) || /^--?[^=]+=/.test(w) || (w.length > 2 && !w.startsWith('--') && opts?.valued.has(w.slice(0, 2)))) todo.push(i + 1);
    else todo.push(i + 1, i + 2);
  }
  return [...slots];
}

// cobra finds gh's second level past its options, reading any but --repo both ways; `--` ends it
const GH_NESTED_OPTS: DispatcherOpts = { valued: new Set(['-R', '--repo']), flags: new Set(), argsAfterDashDash: true, cobra: true };
const GIT_REMOTE_OPTS: DispatcherOpts = { valued: new Set(), flags: new Set(['-v', '--verbose']) };

function subcommandFromInput(run: string[], mayShift?: (k: number) => boolean): boolean {
  const prog = baseName(run[0]);
  if (!SUBCOMMAND_DISPATCHERS.has(prog)) return false;
  const input = (k: number) => k < run.length && fromInput(run[k]!);
  return subcommandSlots(run, mayShift).some((k) => input(k) || (k < run.length && nestedFromInput(prog, run, k, input, mayShift)));
}

function nestedFromInput(prog: string, run: string[], k: number, input: (k: number) => boolean, mayShift?: (k: number) => boolean): boolean {
  if (prog === 'gh') return !GH_OPERAND_SUBCOMMANDS.has(run[k]!) && subcommandSlots(run, mayShift, k + 1, GH_NESTED_OPTS).some(input);
  if (prog !== 'git') return false;
  if (run[k] === 'remote') return subcommandSlots(run, mayShift, k + 1, GIT_REMOTE_OPTS).some(input);
  if (run[k] !== 'stash') return false;
  // git stash with an option or `--` first is an implicit push, whose later words are pathspecs; a word that may vanish doesn't count
  const shifts = mayShift ?? ((j: number) => textMayShift(run[j]!));
  let j = k + 1;
  while (j < run.length && !input(j) && shifts(j)) j++;
  return input(j) && !run[j]!.startsWith('-');
}

// Variables that make node or perl load code before the command runs, or python open a REPL after it
function assignmentHit(word: string): string | undefined {
  const eq = word.indexOf('=');
  const appends = word[eq - 1] === '+';
  const name = word.slice(0, appends ? eq - 1 : eq);
  const value = word.slice(eq + 1);
  // npm copies its node-options setting into NODE_OPTIONS for every script it runs, reading the name in any case
  const node = name === 'NODE_OPTIONS' || /^npm_config_node[_-]options$/i.test(name);
  if (name === 'PYTHONINSPECT') return value ? 'PYTHONINSPECT opens a REPL on stdin' : undefined;
  if (!node && name !== 'PERL5OPT') return undefined;
  // The appended value joins one set earlier, so neither part alone shows what loads
  if (appends) return `${name} appended to, so its full value isn't visible`;
  if (/[$`{]/.test(value)) return `${name} expanded at run time`;
  if (node) return nodeOptionsLoadData(value) ? `${name} loading a data: URL` : undefined;
  // perl reads each whitespace-separated word of PERL5OPT as its own switch, skipping a bare `-`, and the dash is optional
  const hides = value.split(/\s+/).filter(Boolean).some((w) => {
    const walk = walkInterpreter(['perl', w.startsWith('-') ? w : `-${w}`], 'perl', 'perl');
    return 'unaccounted' in walk || walk.code.length > 0 || !!walk.interactive;
  });
  return hides ? `PERL5OPT ${UNACCOUNTED}` : undefined;
}

function nodeOptionsLoadData(value: string): boolean {
  const words = nodeOptionWords(value);
  return words.some((w, k) => {
    const eq = w.indexOf('=');
    const name = (eq < 0 ? w : w.slice(0, eq)).replace(/_/g, '-');
    if (name !== '-r' && !NODE_MODULE_OPTS.has(name)) return false;
    // A URL parser drops tabs and newlines anywhere, and control characters and spaces before the scheme
    const url = ((eq < 0 ? words[k + 1] : w.slice(eq + 1)) ?? '').replace(/[\t\n\r]/g, '');
    return /^[\u0000- ]*data:/i.test(url);
  });
}

// Node splits NODE_OPTIONS on spaces outside double quotes, a backslash inside them escapes the next character, and
// only an appended character starts a word, so `""` adds none
function nodeOptionWords(value: string): string[] {
  const words: string[] = [];
  let cur = '';
  let started = false;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (quoted && c === '\\' && i + 1 < value.length) { cur += value[++i]; started = true; continue; }
    if (c === '"') { quoted = !quoted; continue; }
    if (c === ' ' && !quoted) {
      if (started) words.push(cur);
      cur = '';
      started = false;
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) words.push(cur);
  return words;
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
    /\bfrom\s+(os|posix)\s+import\s+\*/,
    /\bfrom\s+asyncio\s+import\b[^\n]*create_subprocess/,
    /\bimport\s+(subprocess|pty|os)\s+as\b|\bimport\s+posix\b|\bposix_spawnp?\b/,
    /=\s*(os|subprocess|posix)\s*($|[;\n,)])/m,
    /=\s*(os\.(system|popen|exec\w*|spawn\w*)|subprocess\.(run|call|check_call|check_output|Popen|getoutput|getstatusoutput|os))\b(?!\s*\()/,
    /__import__\s*\(|\bimportlib\b|\bgetattr\s*\(\s*(os|subprocess)\b|\bpty\.|create_subprocess_(exec|shell)/,
    /HTTPS?Connection[\s\S]*['"](POST|PUT|PATCH|DELETE)['"]/,
    /\bctypes\b|\bsys\.modules\s*\[|\b_posixsubprocess\b|\b_fork_exec\b/,
    /\bfrom\s+(os|posix)\s+import\s*\(|\bfrom\s+posix\s+import\b/,
  ],
  node: [
    /\b(require|import)\s*\(\s*(?!(['"`])[^'"`$]*\2\s*\))/,
    // Any Bun or Deno reference but a plain Bun.spawn call, which the argv sink reads
    /\bBun\b(?!\.spawn(Sync)?\s*\()|\bDeno\b/,
    /\b(globalThis|self|global|window)\s*(\?\.)?\[|\bReflect\.get\b|\bgetOwnPropertyDescriptor\b/,
    /\bfrom\s*['"`]bun[:'"`]|\b(require|import)\s*\(\s*['"`]bun[:'"`]/,
  ],
  ruby: [/\bopen\s*\(?\s*['"]\|/],
  perl: [/\bopen\s*\(?[^;]*['"]\s*(\|-?|-\|)\s*['"]|\bopen\s*\(?\s*\w+\s*,\s*['"]\s*\|/],
};
const PROCESS_MODULE = /\b(os|subprocess|pty|posix)\b/;
// With a process module imported, a lookup by name can reach any of its functions under any alias
const DYNAMIC_LOOKUP = /\b(getattr|vars|globals|locals|attrgetter|methodcaller)\s*\(|__dict__|__builtins__|\.\s*__(getattribute|getattr|setattr|delattr)__\b/;
// With a process module imported, a rebound function gives a later call options its own text doesn't show
const REBOUND = /__(kw)?defaults__|__class__\s*(\.\s*\w+\s*)?=(?!=)|\.__init__\s*=(?!=)|\btype\s*\(\s*subprocess\./;
// A swapped _execute_child or function body changes what a call runs with no option showing it
const START = /(?:^|[;\r\n])/.source;
const REBOUND_ATTR = new RegExp([
  /\b_execute_child\b|['"]__code__['"]/.source,
  `${START}[ \\t([]*[\\w.]*\\.__code__\\b[ \\t)\\]]*(?:,[^=\\r\\n;:]*|:[^=\\r\\n;]*)?(?<![!<>=])=(?!=)`,
  `${START}[ \\t]*for[ \\t]+(?!\\bin\\b)[\\w,()[\\]*](?:(?!\\bin\\b)[\\w \\t,()[\\]*])*\\.__code__\\b(?:(?!\\bin\\b)[\\w \\t.,()[\\]*])*\\bin\\b`,
  `${START}[ \\t]*(?:async[ \\t]+)?with\\b[^\\r\\n;#:]*\\bas[ \\t]+[\\w(\\[*](?:(?!\\bas\\b)[\\w \\t,()[\\]*])*\\.__code__\\b`,
].join('|'));
// A process module fetched from another by name (`getattr(webbrowser, "subprocess")`, `vars(m)["os"]`)
const NAMED_LOOKUP = /(getattr\s*\([^,()]*,|__getattribute__\s*\(|attrgetter\s*\(|(__dict__|\bvars\s*\([^()]*\)|\bglobals\s*\(\s*\))\s*\[)\s*['"](subprocess|os|posix|pty)['"]/;
// A process module reached as an attribute of another (`webbrowser.subprocess`, `(pathlib).os`), never a later segment
const MODULE_REACH = /\b(?<!\.[ \t]*)([A-Za-z_]\w*)[\s)]*\.\s*(?:subprocess|os|posix|pty|_os)\b/g;
const IMPORT_WORD = /\bimport\b[ \t\f]*/g;
const STATEMENT_REST = /[^\r\n;#]*/y;
const BOUND_NAME = /^\s*([A-Za-z_]\w*)((?:\s*\.\s*[A-Za-z_]\w*)*)(?:\s+as\s+([A-Za-z_]\w*))?/;

// Each `import` is read on its own, so one in a comment or string can't swallow a real one after it
function readImports(code: string, names: Set<string>): void {
  for (const m of code.matchAll(IMPORT_WORD)) {
    for (const item of importList(code, m.index + m[0].length).split(',')) {
      const bound = BOUND_NAME.exec(item);
      if (bound) names.add(bound[3] ?? bound[1]!);
    }
  }
}

// To the end of the statement, or to the `)` closing a parenthesized list, skipping its comments
function importList(code: string, at: number): string {
  if (code[at] !== '(') {
    STATEMENT_REST.lastIndex = at;
    return STATEMENT_REST.exec(code)![0];
  }
  let out = '';
  for (let i = at + 1; i < code.length && code[i] !== ')'; i++) {
    if (code[i] === '#') {
      while (i + 1 < code.length && code[i + 1] !== '\n' && code[i + 1] !== '\r') i++;
      continue;
    }
    out += code[i];
  }
  return out;
}

// child_process functions renamed on the way in (`{execSync: run}`, `{spawn as s}`, `cp['exec' + 'Sync']`)
// Neither bracket run crosses a `[`, so an unclosed `[+[+[+…` can't make it backtrack
const NODE_RENAMED = /\b(exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)\s*(:|\bas\b)|[\w)\]]\s*\[\s*['"`][^\][]*\]|\[[^\][+]*\+[^\][]*\]/;

interface Sink {
  re: RegExp;
  // How the call names its command: one shell string, or a program then an argv array
  form: 'shell' | 'argv';
  // Runs its command through /bin/sh whatever its options say
  shell?: true;
}

const SINKS: Record<Lang, Sink[]> = {
  python: [
    { re: /\bsubprocess\.(run|call|check_call|check_output|Popen)\s*\(/g, form: 'shell' },
    { re: /\bsubprocess\.(getoutput|getstatusoutput)\s*\(/g, form: 'shell', shell: true },
    { re: /\bos\.(system|popen)\s*\(/g, form: 'shell' },
    { re: /\bos\.(exec|spawn)\w*\s*\(/g, form: 'argv' },
    { re: /\b(eval|exec)\s*\(/g, form: 'shell' },
  ],
  node: [
    { re: /\b(execSync|exec)\s*\(/g, form: 'shell' },
    { re: /\b(spawnSync|spawn|execFileSync|execFile|fork)\s*\(/g, form: 'argv' },
    { re: /\beval\s*\(/g, form: 'shell' },
    { re: /\bBun\.(spawnSync|spawn)\s*\(/g, form: 'argv' },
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

// CPython's tokenizer reads a lone CR as a newline, so backslash-CR continues a line too
const CONTINUATION = /\\(\r\n?|\n)/g;

// Inline or script code: commands it runs are checked as clauses; HTTP writes and code it builds count as external
// `literal`: the shell passed the code's words through unchanged, so an exec list in it names exactly what runs
export function scanCode(code: string, lang: CodeLang, check: WriteCheck, literal = false): string | undefined {
  if (lang === 'shell') return scanShellScript(code, check);
  if (code.length > MAX_CODE) return `${lang} code too long to scan`;
  // python drops a backslash-newline inside literals too, so only the name patterns read the joined text
  const joined = lang === 'python' ? code.replace(CONTINUATION, ' ') : code;
  // A continuation can also split a call's own tokens (`os.\⏎system(`), so calls are read with it removed as well
  const removed = lang === 'python' ? code.replace(CONTINUATION, '') : code;
  const texts = [...new Set([code, joined, removed])];
  for (const re of UNFOLLOWED[lang]) {
    if (texts.some((t) => re.test(t))) return `${lang} code reaching a process or network API by another name`;
  }
  const presence = presenceHit(texts, lang);
  if (presence) return presence;
  if (lang === 'python') {
    const bound = new Set<string>();
    for (const t of texts) readImports(t, bound);
    if (bound.size && texts.some((t) => [...t.matchAll(MODULE_REACH)].some((m) => bound.has(m[1]!)))) {
      return 'python code reaching a process module through another module';
    }
    // Tested one statement at a time, so no pattern spans the whole code
    const imports = joined.split(/[\r\n;]/).filter((s) => /\bimport\b/.test(s) && PROCESS_MODULE.test(s));
    if (imports.some((s) => /\bas\b/.test(s))) return 'python code importing a process module under another name';
    if ((imports.length && DYNAMIC_LOOKUP.test(joined)) || texts.some((t) => NAMED_LOOKUP.test(t))) return 'python code looking up a process API by name';
    if (imports.length && texts.some((t) => REBOUND_ATTR.test(t))) return 'python code rebinding a process function';
    // Only subprocess has a function whose options a rebinding can change; `os` alone is mostly paths
    if (imports.some((s) => /\bsubprocess\b/.test(s)) && (texts.some((t) => REBOUND.test(t)) || /\bsetattr\s*\(/.test(joined))) {
      return 'python code rebinding a process function';
    }
  }
  // and on the CRLF-only join, since the lone-CR one also rewrites a backslash-CR inside a literal
  const crlfOnly = lang === 'python' ? code.replace(/\\\r?\n/g, '') : code;
  for (const t of new Set([code, removed, crlfOnly])) {
    const call = scanCalls(t, lang, check, literal);
    if (call) return call;
  }
  if (lang === 'ruby' || lang === 'perl') {
    // Every consecutive pair, since a stray backtick in a regex or an escape shifts a left-to-right pairing
    const ticks = [...code.matchAll(/`/g)].map((m) => m.index);
    for (let k = 0; k + 1 < ticks.length; k++) {
      const body = code.slice(ticks[k]! + 1, ticks[k + 1]);
      if (/[$@]|#\{/.test(body)) return `${lang} backticks with a computed command`;
      // perl and ruby resolve every escape (`\x67`, `\ `) before the shell sees the command
      if (body.includes('\\')) return `${lang} backticks with escapes`;
      // The pair may be two unrelated backticks (`s/[`"]//`), so text that isn't a script isn't escalated as one
      if (!splitShellClauses(body)) continue;
      const hit = check.command(body);
      if (hit) return hit;
    }
  }
  return undefined;
}

function scanCalls(code: string, lang: Lang, check: WriteCheck, literal: boolean): string | undefined {
  for (const re of HTTP_WRITES) if (re.test(code)) return `${lang} HTTP write`;
  if (HTTP_CLIENT.test(code) && HTTP_METHOD_CALL.test(code)) return `${lang} HTTP write`;
  for (const re of OPAQUE) if (re.test(code)) return `${lang} code that decodes or builds what it runs`;
  // Node runs commands only through child_process, so `re.exec(s)` elsewhere isn't a sink
  const childProcess = lang === 'node' && code.includes('child_process');
  if (childProcess && NODE_RENAMED.test(code)) return 'node code renaming a child_process function';
  const sinks = lang === 'node' && !childProcess ? SINKS.node.slice(2) : SINKS[lang];
  let reboundMemo: boolean | undefined;
  const isRebound = () => (reboundMemo ??= rebound(code));
  for (const sink of sinks) {
    for (const m of code.matchAll(sink.re)) {
      const hit = sinkExternal(code, m.index + m[0].length, sink, lang, m[0], check, literal, isRebound);
      if (hit) return hit;
    }
  }
  return undefined;
}

function sinkExternal(
  code: string, at: number, sink: Sink, lang: CodeLang, call: string, check: WriteCheck, literal: boolean, isRebound: () => boolean,
): string | undefined {
  const { form } = sink;
  const lit = literal ? 'literal' as const : undefined;
  const first = readArg(code, at, lang, check.decodes);
  if (!first) return `${lang} ${call.trim()} with a computed command`;
  const isEval = /\beval\b/.test(call) || (lang === 'python' && /^exec\b/.test(call));
  if (isEval) return first.kind === 'string' ? scanCode(first.value[0]!, lang, check, literal) : `${lang} eval of a computed value`;
  if (form === 'shell' && (lang === 'ruby' || lang === 'perl')) return listFormExternal(code, first, lang, call, check, literal);
  const { text: rest, whole, slashed } = callRest(code, first.end, lang);
  const subprocess = lang === 'python' && /^subprocess\./.test(call);
  // A comment before the call closes may hide a positional argument
  if (subprocess && !whole) return `python ${call.trim()} with options the scan can't read`;
  const positional = subprocess ? topLevelArgs(rest) : [];
  const truthy = (k: number) => positional[k] !== undefined && !FALSY.test(positional[k]!);
  // With shell off, executable replaces the program the list names
  if (subprocess && (/\bexecutable\s*=(?!=)/.test(rest) || truthy(2))) return `python ${call.trim()} with an executable override`;
  // main's viaShell read everything after a `/`; keep reading it there
  const viaShell = !!sink.shell || mainViaShell(rest) || (slashed && mainViaShell(code.slice(first.end))) || (subprocess && isRebound())
    || /(^|[,(])\s*\*(?!\*)/.test(rest) || /\]\s*:/.test(rest) || truthy(8) || (subprocess && /\blambda\b/.test(rest))
    || (lang === 'node' && !whole);
  const list = (words: string[]) => {
    if (!viaShell || !words.length) return check.argv(words, lit);
    // A shell runs python's first element as its script, the rest becoming $0, $1… unexpanded; node's words it joins
    if (lang === 'python') return check.command(words[0]!) ?? check.argv(words, lit);
    return check.command(words.join(' ')) ?? check.argv(words);
  };
  if (form === 'shell') return first.kind === 'string' ? check.command(first.value[0]!) : list(first.value);
  if (first.kind === 'list') return list(first.value);
  const second = code[skipWs(code, first.end)] === ',' ? readArg(code, skipWs(code, first.end) + 1, lang, check.decodes) : undefined;
  if (code[skipWs(code, first.end)] === ',' && (!second || second.kind !== 'list')) return `${lang} ${call.trim()} with computed arguments`;
  return list([first.value[0]!, ...(second ? second.value.slice(lang === 'python' ? 1 : 0) : [])]);
}

// Any shell mention but a whole false literal, or options the scan can't read, may hand the list to /bin/sh
const shellEnabled = (text: string) =>
  (text.match(/\bshell\b/g)?.length ?? 0) > (text.match(/\bshell['"]?\s*[=:]\s*(?:False|false)\s*(?=[,)}])/g)?.length ?? 0);
const mainViaShell = (text: string) => shellEnabled(text) || /\*\*|\.\.\./.test(text) || /\]\s*,\s*[A-Za-z_$][\w$]*\s*[,)]/.test(text);

// Python can rebind a subprocess function elsewhere so a call runs with options its own text doesn't show:
// a shell mention anywhere counts, and once the code assigns an attribute, so do forwarded or escaped options
function rebound(code: string): boolean {
  // A 3.12 f-string may nest its own quote, so a `#` inside one can't be told from a comment
  const text = /(^|[^\w'"])[rRbB]?[fF][rRbB]?['"]/.test(code) ? code : withoutPythonComments(code);
  if (shellEnabled(text)) return true;
  return /[\w)\]]\s*\.\s*\w+\s*=(?!=)/.test(code)
    && (/[,(]\s*(\*|\.\.\.)|\blambda\b/.test(code) || /(['"])[^'"\n\\]*\\[^'"\n]*\1\s*:/.test(code));
}

function withoutPythonComments(code: string): string {
  let out = '';
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === '#') {
      // CPython ends a line at a lone CR too
      while (i < code.length && code[i] !== '\n' && code[i] !== '\r') i++;
      out += '\n';
      continue;
    }
    if (c === '"' || c === "'") {
      const q = code.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + q.length;
      while (j < code.length && !code.startsWith(q, j)) j += code[j] === '\\' ? 2 : 1;
      j = Math.min(code.length, j + q.length);
      out += code.slice(i, j);
      i = j - 1;
      continue;
    }
    out += c;
  }
  return out;
}

const KEY_AFTER = /\s*:/y;

// The call's own options up to its closing paren, so a later call can't speak for this one
function callRest(code: string, from: number, lang: CodeLang): { text: string; whole: boolean; slashed: boolean } {
  const unread = { text: code.slice(from), whole: false, slashed: false };
  let depth = 1;
  let out = '';
  let slashed = false;
  for (let i = from; i < code.length; i++) {
    const c = code[i]!;
    // A comment, regex, template or triple quote may hold a `)` this can't place; python has no regex literal
    if ('#`'.includes(c) || (c === '/' && lang !== 'python') || ((c === '"' || c === "'") && code.startsWith(c.repeat(3), i))) return unread;
    if (c === '/') slashed = true;
    if (c === '\\') { out += code.slice(i, i + 2); i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      if (j >= code.length) return unread;
      // Only a `shell` key is an option, and an escaped key may spell it; a truthy string mustn't read as ''
      const body = code.slice(i + 1, j);
      KEY_AFTER.lastIndex = j + 1;
      const escapedKey = body.includes('\\') && KEY_AFTER.test(code);
      out += c + (body === 'shell' || escapedKey ? 'shell' : body ? 'x' : '') + c;
      i = j;
      continue;
    }
    out += c;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return { text: out, whole: true, slashed };
  }
  return unread;
}

const FALSY = /^(False|0|None|''|"")$/;

// The call's positional arguments after the first, at their Popen index; [0] is what's left of the first
function topLevelArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of text) {
    if (')]}'.includes(c) && depth-- === 0) break;
    if ('([{'.includes(c)) depth++;
    if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur.trim());
  if (out.length > 1 && out[out.length - 1] === '') out.pop();
  const end = out.findIndex((a) => /^(\*|[A-Za-z_]\w*\s*=(?!=))/.test(a));
  return end < 0 ? out : out.slice(0, end);
}

// A trailing Ruby keyword, hash-rocket or block argument (`exception: true`, `&:read`) names no command
const OPTIONS_ARG = /^\s*(&|[A-Za-z_]\w*:(?!:)|:\w+\s*=>|(['"])[^'"]*\2\s*=>)/;

// Ruby and Perl run `system("gh", "pr", "merge")` as an argv, a leading [cmd, argv0] pair naming the program
function listFormExternal(code: string, first: Arg, lang: CodeLang, call: string, check: WriteCheck, literal: boolean): string | undefined {
  const lit = literal ? 'literal' as const : undefined;
  const args = [first];
  let end = skipWs(code, first.end);
  while (code[end] === ',' && !(lang === 'ruby' && OPTIONS_ARG.test(code.slice(end + 1, end + 200)))) {
    const next = readArg(code, end + 1, lang, check.decodes);
    if (!next) return `${lang} ${call.trim()} with computed arguments`;
    args.push(next);
    end = skipWs(code, next.end);
  }
  const own = first.kind === 'string' ? check.command(first.value[0]!) : check.argv(first.value, lit);
  if (own || args.length === 1) return own;
  return check.argv([first.value[0]!, ...args.slice(1).flatMap((a) => a.value)], lit);
}

interface Arg { kind: 'string' | 'list'; value: string[]; end: number }

// A call's argument when spelled out whole (a literal or a list of them); a variable, `+` or format is undefined
function readArg(code: string, at: number, lang: CodeLang, decodes = false): Arg | undefined {
  let i = skipWs(code, at);
  let arg: Arg | undefined;
  if (code[i] === '[') {
    const value: string[] = [];
    i = skipWs(code, i + 1);
    while (code[i] !== ']') {
      const lit = readLiteral(code, i, lang, decodes);
      if (!lit) return undefined;
      value.push(lit.value);
      i = skipWs(code, lit.end);
      if (code[i] === ',') i = skipWs(code, i + 1);
      else if (code[i] !== ']') return undefined;
    }
    arg = { kind: 'list', value, end: i + 1 };
  } else {
    const lit = readLiteral(code, i, lang, decodes);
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

// The escapes python, JS, ruby and perl double-quoted strings all read the same way
const ESCAPED: Record<string, string> = { n: '\n', t: '\t', r: '\r' };
// Every escape python decodes; after any other character (`\d`) it keeps the backslash
const PYTHON_ESCAPES = '\\\'"abfnrtvxNuU01234567\n\r';
// Every escape JS decodes to something else; after any other character (`\.`) it drops the backslash
const NODE_ESCAPES = '\\\'"`bfvxu0123456789\n\r  ';
// Ruby and perl read escapes before many letters and digits (perl `\o{…}`, `\F`), so only punctuation drops its backslash
const RUBY_PERL_KEPT = /[\w\\'"`\n\r]/;

// A plain string literal; f-strings, interpolated templates, Ruby/Perl interpolation and escapes like \x67 are not plain
function readLiteral(code: string, i: number, lang: CodeLang, decodes = false): { value: string; end: number } | undefined {
  let j = i;
  while (/[rbuRBU]/.test(code[j] ?? '')) j++;
  if (/[fF]/.test(code[j] ?? '')) return undefined;
  const q = code[j];
  if (q !== '"' && q !== "'" && q !== '`') return undefined;
  // In a raw or single-quoted string the backslash reaches the shell, which resolves it, not the language
  const verbatim = /[rR]/.test(code.slice(i, j)) || ((lang === 'ruby' || lang === 'perl') && q === "'");
  const triple = code.startsWith(q.repeat(3), j);
  const close = triple ? q.repeat(3) : q;
  let k = j + close.length;
  let value = '';
  while (k < code.length && !code.startsWith(close, k)) {
    if (code[k] === '\\' && k + 1 < code.length) {
      const next = code[k + 1]!;
      // A raw or single-quoted string keeps most backslashes; any other escape decodes only where the language's reading is certain
      const decoded = !decodes ? undefined
        : verbatim ? (lang === 'python' ? `\\${next}` : lang === 'node' ? undefined : "\\'".includes(next) ? next : `\\${next}`)
        : ESCAPED[next] ?? (lang === 'python' && !PYTHON_ESCAPES.includes(next) ? `\\${next}`
          : lang === 'node' && !NODE_ESCAPES.includes(next) ? next
          : (lang === 'ruby' || lang === 'perl') && !RUBY_PERL_KEPT.test(next) ? next : undefined);
      if (decoded !== undefined) {
        value += decoded;
        k += 2;
        continue;
      }
      // Python keeps the backslash before a backtick, so the shell sees `\`` and the substitution is still live
      const escapes = lang === 'python' ? `\\'"` : `\\'"\``;
      if (verbatim || !escapes.includes(code[k + 1]!)) return undefined;
      value += code[k + 1];
      k += 2;
      continue;
    }
    value += code[k];
    k++;
  }
  if (k >= code.length) return undefined;
  if (q === '`' && value.includes('${')) return undefined;
  if (q === '"' && /#\{|\$[A-Za-z_{]/.test(value)) return undefined;
  if ((lang === 'ruby' || lang === 'perl') && !verbatim && /[$@]|#\{/.test(value)) return undefined;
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
