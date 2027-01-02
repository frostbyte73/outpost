// Ported from frostbyte73/majula packages/policy/src/runner.ts; carry its fixes over.

import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isPathUnder } from './allowlist.js';
import { SHELLS, langOf, walkInterpreter, walkShell } from './command-opts.js';
import { XARGS_OPERAND, peelToCommand, type CodeLang } from './inline-code.js';
import { clauseArgv } from './shell-safety.js';
import { splitShellClauses } from './shell-split.js';
import { classifyBashCommand, scanScript } from './tool-classify.js';

export interface WorktreeReader {
  cwd: string;
  roots: string[];
  // undefined for a file that is absent, too big, unreadable or not a regular file
  readFile: (absPath: string) => string | undefined;
  // The first bytes of a regular file
  head: (absPath: string, bytes: number) => string | undefined;
  // Anything but a directory, a FIFO included
  exists: (absPath: string) => boolean;
  listDir: (absPath: string) => string[];
  // Charges one scan's shared work budget; false once it is spent
  spend: (bytes: number) => boolean;
}

interface Script { path: string; lang: CodeLang; text: string }

// A runner call's definition: what it runs, whose recipe lines are scanned again as commands from `cwd`
export interface RunnerDefinition {
  name: string;
  cwd: string;
  // The shell lines its recipe or script entry runs
  recipe: string[];
  // Worktree files it runs, scanned as code
  scripts: Script[];
  // Definitions or targets that exist but couldn't be read or resolved, so the scan can't vouch for the call
  unreadable: string[];
}

const MAX_DEFINITION = 64 * 1024;
// Past this a line is refused before any pattern runs on it
const MAX_LINE = 4096;
// Every byte read, recipe line collected and script scanned in one call counts against this
const MAX_SCAN_BYTES = 1024 * 1024;
const MAX_RECIPE_LINES = 2000;
const MAX_MAGE_FILES = 20;
const MAX_DEPTH = 3;
const OVER_BUDGET = 'the definition (past the scan budget)';
const OPEN_COST = 1024;
const MAX_INCLUDE_DEPTH = 8;
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'];
const JUSTFILES = ['justfile', 'Justfile', '.justfile'];
const TASKFILES = ['Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml', 'taskfile.yaml'];
const SCRIPT_EXT: Record<string, CodeLang> = { py: 'python', js: 'node', mjs: 'node', cjs: 'node', ts: 'node', rb: 'ruby', pl: 'perl', sh: 'shell', bash: 'shell', zsh: 'shell' };
const RUNNERS = new Set(['make', 'gmake', 'just', 'task', 'mage', 'npm', 'pnpm', 'yarn', 'bun']);
const NODE_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const CWD_CHANGERS = new Set(['cd', 'pushd', 'popd']);
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
const CONTINUATION = /\\\n[ \t]*/g;

export function fsReader(worktree: string): WorktreeReader {
  let left = MAX_SCAN_BYTES;
  return {
    cwd: worktree,
    roots: [worktree],
    readFile: (abs) => {
      const got = readPrefix(abs, MAX_DEFINITION);
      return got && !got.more ? got.text : undefined;
    },
    head: (abs, bytes) => readPrefix(abs, bytes)?.text,
    exists: (abs) => attempt(() => !statSync(abs).isDirectory(), false),
    listDir: (abs) => attempt(() => readdirSync(abs), []),
    spend: (bytes) => (left -= bytes) >= 0,
  };
}

// One open, so the file checked is the file read, and O_NONBLOCK so a FIFO can't hold the gate
function readPrefix(abs: string, max: number): { text: string; more: boolean } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(abs, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return undefined;
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (let got = 1; got > 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, n);
    return { text: buf.toString('utf8', 0, Math.min(n, max)), more: n > max };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Why a runner call in `command` is an external write: its recipe or a script it runs writes, or the check can't read it
export function runnerExternal(command: string, worktree: string): string | undefined {
  return scanCommand(command, fsReader(worktree), 0, false);
}

function scanCommand(command: string, reader: WorktreeReader, depth: number, movedBefore: boolean): string | undefined {
  const clauses = splitShellClauses(command);
  if (!clauses) return undefined;
  let moved = movedBefore;
  for (const c of clauses) {
    const words = bareWords(clauseArgv(c.text));
    if (!words.length) continue;
    if (CWD_CHANGERS.has(words[0]!)) {
      moved = true;
      continue;
    }
    if (changesDir(words)) moved = true;
    const argv = commandWords(words);
    if (typeof argv === 'string') {
      const hit = depth >= MAX_DEPTH ? 'nested past the depth cap' : scanCommand(argv, reader, depth + 1, moved);
      if (hit) return hit;
      continue;
    }
    if (!argv?.length) continue;
    const prog = base(argv[0]);
    if (moved && runsWorktreeCode(argv[0]!, prog, reader)) return `${prog} after a cd the check can't follow`;
    // A recipe line past the cap that would run more worktree code can't be followed, so it isn't vouched for
    if (depth > MAX_DEPTH) {
      if (runsWorktreeCode(argv[0]!, prog, reader)) return 'nested past the depth cap';
      continue;
    }
    const def = resolveRunner(argv, reader);
    if (!def) continue;
    if (def.unreadable.length) return `${def.name} names ${def.unreadable.join(', ')}, which can't be read`;
    for (const line of def.recipe) {
      const v = classifyBashCommand(line, 1);
      const hit = v.effect === 'external-write' ? v.reason : scanCommand(line, { ...reader, cwd: def.cwd }, depth + 1, false);
      if (hit) return `${def.name} runs ${hit}`;
    }
    for (const s of def.scripts) {
      const hit = scanScript(s.text, s.lang);
      if (hit) return `${def.name} runs ${hit}`;
    }
  }
  return undefined;
}

// A clause's words with the subshell, group and reserved-word syntax around the command taken off
function bareWords(words: string[]): string[] {
  const out = [...words];
  while (out.length) {
    const w = out[0]!.replace(/^[({]+/, '');
    if (w === '' || RESERVED.has(w)) {
      out.shift();
      continue;
    }
    out[0] = w;
    break;
  }
  if (out.length) {
    const last = out[out.length - 1]!.replace(/[)};]+$/, '');
    if (last) out[out.length - 1] = last;
    else out.pop();
  }
  return out;
}

const ENV_VALUED = new Set(['-u', '--unset', '-S', '--split-string']);
const SUDO_VALUED = new Set(['-u', '-g', '-h', '-p', '-r', '-t', '-U', '-C', '-T', '--user', '--group', '--host', '--prompt', '--role', '--type', '--other-user', '--close-from', '--command-timeout']);

// Whether env's or sudo's own options, before the command they run, move it to another directory
function changesDir(words: string[]): boolean {
  const prog = base(words[0]);
  if (prog !== 'env' && prog !== 'sudo') return false;
  const dirLetter = prog === 'env' ? 'C' : 'D';
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (prog === 'env' && /^[A-Za-z_]\w*=/.test(w)) continue;
    if (w === '--' || !w.startsWith('-')) return false;
    if (w.startsWith('--chdir') || (!w.startsWith('--') && w.slice(1).includes(dirLetter))) return true;
    if ((prog === 'env' ? ENV_VALUED : SUDO_VALUED).has(w)) i++;
  }
  return false;
}

// The command a clause runs under its wrappers, or the nested script (a shell's -c, eval, env -S) it hands on
function commandWords(words: string[]): string[] | string | undefined {
  const peeled = peelToCommand(words);
  if (!peeled) return undefined;
  if ('script' in peeled) return peeled.script;
  return nestedScript(peeled.argv) ?? peeled.argv;
}

function nestedScript(argv: string[]): string | undefined {
  const prog = base(argv[0]);
  if (prog === 'eval') return argv.slice(1).join(' ');
  if (!SHELLS.has(prog)) return undefined;
  const walk = walkShell(argv.slice(1), prog);
  return 'unaccounted' in walk || !walk.c || walk.operandAt === undefined ? undefined : argv[1 + walk.operandAt];
}

// A program that may read a definition or script relative to a cwd the check no longer knows
function runsWorktreeCode(word: string, prog: string, r: WorktreeReader): boolean {
  const path = word.includes('/') && (!isAbsolute(word) || lexicalPath(r.cwd, word) === undefined || !!resolveIn(r, word));
  return RUNNERS.has(prog) || SHELLS.has(prog) || langOf(prog) !== undefined || path;
}

type Read = (word: string) => string | undefined;
// Records why the scan can't vouch for the call
type Fail = (why: string) => undefined;

// The runner definition for one peeled clause, or undefined when it doesn't run worktree code
export function resolveRunner(argv: string[], reader: WorktreeReader): RunnerDefinition | undefined {
  const prog = base(argv[0]);
  const unreadable: string[] = [];
  const fail: Fail = (why) => void unreadable.push(why);
  const located = runnerDir(prog, argv.slice(1), reader);
  const r = { ...reader, cwd: located.dir };
  const read: Read = (word) => {
    // A dir or workspace the runner picks matters only once a definition is actually read
    if (located.blocked) return fail(located.blocked);
    // Every attempt costs, so missing, refused and oversized reads can't run unbounded either
    if (!r.spend(OPEN_COST)) return fail(OVER_BUDGET);
    const abs = resolveIn(r, word);
    if (!abs) {
      // A definition past the roots (a symlink out, a path outside, `~`) is one the check can't vouch for
      const lexical = lexicalPath(r.cwd, word);
      return lexical === undefined || r.exists(lexical) ? fail(lexical ?? word) : undefined;
    }
    const text = r.readFile(abs);
    if (text === undefined || hasLongLine(text)) return r.exists(abs) ? (r.spend(MAX_DEFINITION), fail(abs)) : undefined;
    return r.spend(text.length) ? text : fail(OVER_BUDGET);
  };
  const found = runnerRecipe(prog, located.args, argv, r, read, unreadable, fail);
  if (!found && !unreadable.length) return undefined;
  return unreadable.length || !found
    ? { name: found?.name ?? prog, cwd: r.cwd, recipe: [], scripts: [], unreadable }
    : { ...found, cwd: r.cwd, unreadable };
}

function hasLongLine(text: string): boolean {
  return text.split('\n').some((l) => l.length > MAX_LINE);
}

function commandScript(argv: string[], r: WorktreeReader, read: Read): Script | undefined {
  const op = scriptOperand(base(argv[0]), argv);
  const word = op?.path ?? argv[0]!;
  if (!op) {
    // An absolute path that resolves outside the worktree is an installed program; one that won't resolve fails closed below
    if (!word.includes('/') || (isAbsolute(word) && lexicalPath(r.cwd, word) !== undefined && !resolveIn(r, word))) return undefined;
    const abs = resolveIn(r, word);
    // bash refuses a file as binary only for a NUL in the first line of its first 80 bytes, and never one with a shebang
    const head = abs && r.head(abs, 80);
    if (head && !head.startsWith('#!') && head.split('\n', 1)[0]!.includes('\0')) return undefined;
  }
  const text = read(word);
  const path = resolveIn(r, word) ?? word;
  return text === undefined ? undefined : { path, lang: op?.lang ?? codeLang(path, text) ?? 'shell', text };
}

interface OptSpec { short?: string; long: string[] }

// Where a runner reads its definitions from; only npm/pnpm/yarn/bun/make/just/task move it
const DIR_OPTS: Record<string, OptSpec> = {
  make: { short: 'C', long: ['--directory'] },
  gmake: { short: 'C', long: ['--directory'] },
  npm: { long: ['--prefix'] },
  pnpm: { short: 'C', long: ['--dir'] },
  yarn: { long: ['--cwd'] },
  bun: { long: ['--cwd'] },
  just: { short: 'd', long: ['--working-directory'] },
  task: { short: 'd', long: ['--dir'] },
};
const FILE_OPTS: Record<string, OptSpec> = {
  make: { short: 'f', long: ['--file', '--makefile'] },
  gmake: { short: 'f', long: ['--file', '--makefile'] },
  just: { short: 'f', long: ['--justfile'] },
  task: { short: 't', long: ['--taskfile'] },
};
// Options that pick workspace packages by name or run them all, which only the runner can resolve
const WORKSPACE_OPTS: Record<string, string[]> = {
  npm: ['-w', '--workspace', '--workspaces', '-ws'],
  pnpm: ['--filter', '-F', '-r', '--recursive'],
  bun: ['--filter'],
};

// One option's value among the args before `--`, with its words; `bad` when it is clustered, repeated or unreadable
function optArg(args: string[], spec: OptSpec | undefined): { value?: string; at?: number; width?: number; bad?: string } {
  if (!spec) return {};
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  let found: { value: string; at: number; width: number } | undefined;
  for (let i = 0; i < end; i++) {
    const a = args[i]!;
    const long = spec.long.find((o) => a === o || a.startsWith(`${o}=`));
    const short = spec.short && !a.startsWith('--') && a.startsWith(`-${spec.short}`);
    let hit: { value: string; at: number; width: number } | undefined;
    if (long) hit = a === long ? { value: args[i + 1] ?? '', at: i, width: 2 } : { value: a.slice(long.length + 1), at: i, width: 1 };
    else if (short) hit = a.length === 2 ? { value: args[i + 1] ?? '', at: i, width: 2 } : { value: a.slice(2), at: i, width: 1 };
    // A cluster such as `-kC` or `-kC../x` hides the option among the letters before its first non-letter
    else if (spec.short && /^-[A-Za-z]/.test(a) && /^-[A-Za-z]*/.exec(a)![0].slice(2).includes(spec.short)) return { bad: a };
    if (!hit) continue;
    if (found) return { bad: a };
    found = hit;
    if (hit.width === 2) i++;
  }
  if (!found) return {};
  return found.value === '-' || !found.value ? { bad: found.value || args[found.at]! } : found;
}

function withoutOpt(args: string[], o: { at?: number; width?: number }): string[] {
  return o.at === undefined ? args : [...args.slice(0, o.at), ...args.slice(o.at + (o.width ?? 1))];
}

// The directory a runner reads its definition from, with that option taken out of its args; `blocked` names
// a target outside the roots, one that can't be resolved, or a workspace picked by name
function runnerDir(prog: string, args: string[], r: WorktreeReader): { dir: string; args: string[]; blocked?: string } {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  const ws = args.slice(0, end).find((a) => (own(WORKSPACE_OPTS, prog) ?? []).some((o) => a === o || a.startsWith(`${o}=`)));
  const dir = optArg(args, own(DIR_OPTS, prog));
  const rest = withoutOpt(args, dir);
  if (dir.bad) return { dir: r.cwd, args: rest, blocked: dir.bad };
  const found = dir.value === undefined ? r.cwd : resolveIn(r, dir.value);
  if (!found) return { dir: r.cwd, args: rest, blocked: dir.value };
  return { dir: found, args: rest, ...(ws ? { blocked: ws } : {}) };
}

interface Found { name: string; recipe: string[]; scripts: Script[] }

const RUNNER_VALUED = new Set(['--registry', '--tag', '--userconfig', '--loglevel', '--cache', '--scope']);
const VALUED_BY_RUNNER: Record<string, string[]> = { npm: ['-w', '--workspace'], pnpm: ['-F', '--filter', '--reporter'], bun: ['--filter'] };
const NPM_LIFECYCLE: Record<string, string> = { test: 'test', t: 'test', start: 'start', stop: 'stop', restart: 'restart' };
// Commands yarn, pnpm and bun run themselves rather than as a package.json script
const PM_BUILTINS = new Set([
  'install', 'i', 'add', 'remove', 'rm', 'ls', 'list', 'view', 'info', 'why', 'outdated', 'update', 'up', 'upgrade', 'exec',
  'dlx', 'x', 'create', 'init', 'link', 'unlink', 'pack', 'publish', 'login', 'logout', 'config', 'cache', 'audit', 'import',
  'patch', 'rebuild', 'store', 'env', 'bin', 'root', 'prune', 'dedupe', 'set', 'version', 'help',
]);
const BUN_BUILTINS = new Set(['test', 'build', 'pm', 'repl']);

function runnerRecipe(prog: string, args: string[], argv: string[], r: WorktreeReader, read: Read, unreadable: string[], fail: Fail): Found | undefined {
  const file = optArg(args, own(FILE_OPTS, prog));
  const rest = withoutOpt(args, file);
  const valued = new Set([...RUNNER_VALUED, ...(own(VALUED_BY_RUNNER, prog) ?? [])]);
  const words: string[] = [];
  const at: number[] = [];
  for (let i = 0; i < rest.length && rest[i] !== '--'; i++) {
    if (!rest[i]!.startsWith('-')) {
      words.push(rest[i]!);
      at.push(i);
    } else if (valued.has(rest[i]!)) i++;
  }
  const named = (name: string | undefined) => {
    if (name !== undefined && (name.includes('$') || name.includes(XARGS_OPERAND))) fail(name);
    return name;
  };
  const definition = (names: string[]) =>
    file.bad ? fail(file.bad) : file.value !== undefined ? read(file.value) : firstRead(names, read);
  if (NODE_RUNNERS.has(prog)) {
    const shell = rest.find((a) => a === '--script-shell' || a.startsWith('--script-shell='));
    if (shell) return fail(shell);
    const builtin = (w: string) => PM_BUILTINS.has(w) || (prog === 'bun' && BUN_BUILTINS.has(w));
    if (prog === 'yarn' && (words[0] === 'workspace' || words[0] === 'workspaces')) {
      const runs = words[0] === 'workspace' ? words[2] : words[1] === 'foreach' || words[1] === 'run' ? words[1] : undefined;
      return runs && !builtin(runs) ? fail(`yarn ${words[0]}`) : undefined;
    }
    const k = words[0] === 'run' || words[0] === 'run-script' ? 1 : 0;
    const name = named(k ? words[1] : prog === 'npm' ? own(NPM_LIFECYCLE, words[0] ?? '') : words[0] && !builtin(words[0]) ? words[0] : undefined);
    if (!name || unreadable.length) return undefined;
    const pkg = read('package.json');
    if (pkg === undefined) return undefined;
    const scripts = packageScripts(pkg);
    if (!Object.hasOwn(scripts, name)) return undefined;
    // npm hands a script its positional args and everything after `--`; the others hand it every word after its name
    const after = rest.slice(at[k]! + 1);
    const dash = after.indexOf('--');
    const extra = prog !== 'npm' ? after.filter((a) => a !== '--')
      : [...(dash < 0 ? after : after.slice(0, dash)).filter((a, i, ws) => !a.startsWith('-') && !valued.has(ws[i - 1] ?? '')),
        ...(dash < 0 ? [] : after.slice(dash + 1))];
    const recipe = [`pre${name}`, name, `post${name}`].filter((n) => Object.hasOwn(scripts, n)).map((n) =>
      n === name && extra.length ? `${scripts[n]} ${extra.map(shellQuote).join(' ')}` : scripts[n]!);
    return found(`${prog} ${name}`, recipe);
  }
  if (prog === 'make' || prog === 'gmake') {
    if (rest.some((a) => a === '-E' || a.startsWith('--eval'))) return fail('make --eval');
    const text = definition(MAKEFILES);
    if (text === undefined) return undefined;
    const targets = makeTargets(text, read, r);
    if (!targets) return fail(OVER_BUDGET);
    for (const a of rest) if (/^[A-Za-z_]\w*=/.test(a)) targets.vars.set(a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1));
    const asked = makeGoals(rest).map(named) as string[];
    if (unreadable.length) return undefined;
    const missing = asked.find((g) => !targets.rules.has(g));
    if (missing) return fail(`target ${missing}`);
    const goals = asked.length ? [...new Set(asked)] : [targets.first].filter((t): t is string => !!t);
    // Parse-time `$(shell …)` runs whatever the goal, so it's scanned with every recipe
    const lines: string[] = [...targets.parseTime];
    const visited = new Set<string>();
    for (const stack = [...goals]; stack.length;) {
      const g = stack.pop()!;
      const t = targets.rules.get(g);
      if (visited.has(g) || !t) continue;
      visited.add(g);
      for (const l of t.recipe) if (lines.push(l) > MAX_RECIPE_LINES) return fail(OVER_BUDGET);
      for (const p of t.prereqs) stack.push(p);
    }
    const recipe: string[] = [];
    for (const l of lines) {
      const expanded = expandMakeVars(l, targets.vars, r.spend);
      if (!expanded || recipe.length + expanded.length > MAX_RECIPE_LINES) return fail(OVER_BUDGET);
      recipe.push(...expanded.map((e) => e.trim().replace(/^[@+-]+\s*/, '')));
    }
    return found(`make ${goals.join(' ')}`.trim(), recipe);
  }
  if (prog === 'just') {
    const src = definition(JUSTFILES);
    if (src === undefined) return undefined;
    const text = src.replace(CONTINUATION, ' ');
    if (hasLongLine(text)) return fail(OVER_BUDGET);
    const name = named(words[0] ?? justDefault(text));
    if (!name || unreadable.length) return undefined;
    return found(`just ${name}`, indentedBody(text, new RegExp(`^@?${escapeRe(name)}\\b[^:=]*:(?!=)`)));
  }
  if (prog === 'task') {
    const text = definition(TASKFILES);
    const name = named(words[0] ?? 'default')!;
    return text === undefined || unreadable.length ? undefined : found(`task ${name}`, taskCmds(text, name));
  }
  if (prog === 'mage') {
    const name = named(words[0]);
    const files = mageFiles(r);
    if (!name || files.length === 0 || unreadable.length) return undefined;
    if (files.length > MAX_MAGE_FILES) return fail('magefiles/ (too many files)');
    return found(`mage ${name}`, files.flatMap((f) => mageCommands(read(f) ?? '', name)));
  }
  const script = commandScript([argv[0]!, ...args], r, read);
  return script ? { name: `${prog} ${script.path}`, recipe: [], scripts: [script] } : undefined;

  // A recipe whose lines all fit the line cap and the scan budget
  function found(name: string, recipe: string[]): Found | undefined {
    return recipe.every((l) => l.length <= MAX_LINE && r.spend(l.length)) ? { name, recipe, scripts: [] } : fail(OVER_BUDGET);
  }
}

// The script file a shell or interpreter runs; inline code and stdin are hiddenExternal's to judge
function scriptOperand(prog: string, argv: string[]): { path: string; lang: CodeLang } | undefined {
  if (SHELLS.has(prog)) {
    const walk = walkShell(argv.slice(1), prog);
    if ('unaccounted' in walk || walk.c || walk.operandAt === undefined) return undefined;
    const path = argv[1 + walk.operandAt];
    return path ? { path, lang: 'shell' } : undefined;
  }
  const lang = langOf(prog);
  if (!lang) return undefined;
  const walk = walkInterpreter(argv, lang, prog);
  if ('unaccounted' in walk || walk.code.length || walk.module || walk.operandAt === undefined) return undefined;
  const path = argv[walk.operandAt];
  return path ? { path, lang } : undefined;
}

// A named file's language when it is code (a script extension or a shebang); a README or config file isn't
function codeLang(path: string, text: string): CodeLang | undefined {
  const byExt = own(SCRIPT_EXT, ext(path));
  if (byExt) return byExt;
  const shebang = /^#!\s*(\S+)([^\n]*)/.exec(text);
  if (!shebang) return undefined;
  let interp = base(shebang[1]);
  // `#!/usr/bin/env [-S] [NAME=value…] python3` names its interpreter after env's own words
  if (interp === 'env') interp = base(shebang[2]!.trim().split(/\s+/).find((w) => w && !w.startsWith('-') && !w.includes('=')));
  return langOf(interp) ?? 'shell';
}

// The worktree path a word names, lexically; undefined for a word the shell expands or a `..` normalize() could fold past a symlink
function lexicalPath(cwd: string, word: string): string | undefined {
  if (!word || /[$`*?[]|<\(/.test(word) || word.startsWith('~') || word.includes(XARGS_OPERAND) || word.split('/').includes('..')) return undefined;
  return normalize(isAbsolute(word) ? word : join(cwd, word));
}

// An absolute path inside the roots, symlinks resolved, for a worktree-relative or absolute word
function resolveIn(r: WorktreeReader, word: string): string | undefined {
  const abs = lexicalPath(r.cwd, word);
  return abs && r.roots.some((root) => isPathUnder(abs, root)) ? abs : undefined;
}

function packageScripts(pkg: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const s = attempt(() => (JSON.parse(pkg) as { scripts?: Record<string, unknown> }).scripts ?? {}, {});
  for (const [k, v] of Object.entries(s)) if (typeof v === 'string') out[k] = v;
  return out;
}

// A table entry for a word from the command or a file, never one Object.prototype supplies
function own<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function attempt<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function firstRead(names: string[], read: Read): string | undefined {
  for (const n of names) {
    const t = read(n);
    if (t !== undefined) return t;
  }
  return undefined;
}

function makeGoals(args: string[]): string[] {
  const goals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (/^(-I|--include-dir|-o|-W)$/.test(a)) { i++; continue; }
    // -j takes only an optional number
    if ((a === '-j' || a === '--jobs') && /^\d+$/.test(args[i + 1] ?? '')) { i++; continue; }
    if (a.startsWith('-') || a.includes('=')) continue;
    goals.push(a);
  }
  return goals;
}

interface MakeRule { prereqs: Set<string>; recipe: string[] }

interface MakeFile { first?: string; rules: Map<string, MakeRule>; vars: Map<string, string>; parseTime: string[] }

// Targets, prerequisites, recipes, variables and parse-time `$(shell …)` lines, every `include` read once; undefined past the budget
function makeTargets(text: string, read: Read, r: WorktreeReader): MakeFile | undefined {
  const rules = new Map<string, MakeRule>();
  const vars = new Map<string, string>();
  const parseTime: string[] = [];
  const included = new Set<string>();
  let first: string | undefined;
  const parse = (src: string, depth: number): boolean => {
    if (depth > MAX_INCLUDE_DEPTH) return false;
    let current: MakeRule[] = [];
    for (const line of src.replace(CONTINUATION, ' ').split('\n')) {
      if (line.length > MAX_LINE) return false;
      if (line.startsWith('\t')) {
        const cmd = line.slice(1).trim().replace(/^[@+-]+\s*/, '');
        if (!cmd) continue;
        if (!r.spend(cmd.length * current.length)) return false;
        for (const rule of current) rule.recipe.push(cmd);
        continue;
      }
      if (!line.startsWith('#') && /\$[({]shell\s/.test(line) && parseTime.push(line) > MAX_RECIPE_LINES) return false;
      const assign = /^\s*(?:export\s+|override\s+)?([A-Za-z_][\w]*)\s*(\?|:|::|\+)?=\s*(.*)$/.exec(line);
      if (assign) {
        const [, name, op, value] = assign;
        if (op === '?' && vars.has(name!)) continue;
        const v = value!.trim();
        const old = op === '+' ? vars.get(name!) : undefined;
        // Concatenation without a trim stays a rope, so an append costs only its own piece
        if (!r.spend(v.length + 1)) return false;
        vars.set(name!, old ? `${old} ${v}` : v);
        current = [];
        continue;
      }
      const inc = /^(?:-|s)?include\s+(.+)$/.exec(line);
      if (inc) {
        for (const f of inc[1]!.trim().split(/\s+/)) {
          const key = resolveIn(r, f) ?? f;
          if (included.has(key)) continue;
          included.add(key);
          const t = read(f);
          if (t !== undefined && !parse(t, depth + 1)) return false;
        }
        continue;
      }
      const m = /^([^\s:#=][^:=]*):(?!=)([^;=]*)(?:;(.*))?$/.exec(line);
      if (!m) {
        if (line.trim() && !line.startsWith('#')) current = [];
        continue;
      }
      if (!r.spend(line.length)) return false;
      current = [...new Set(m[1]!.trim().split(/\s+/))].map((name) => {
        if (!first && !name.startsWith('.')) first = name;
        const rule = rules.get(name) ?? { prereqs: new Set<string>(), recipe: [] };
        for (const p of m[2]!.trim().split(/\s+/)) if (p) rule.prereqs.add(p);
        if (m[3]?.trim()) rule.recipe.push(m[3].trim());
        rules.set(name, rule);
        return rule;
      });
    }
    return true;
  };
  return parse(text, 0) ? { first, rules, vars, parseTime } : undefined;
}

const MAKE_BUILTINS = new Map([['MAKE', 'make'], ['CC', 'cc'], ['CXX', 'c++'], ['RM', 'rm -f'], ['AR', 'ar'], ['SHELL', '/bin/sh']]);
// What an unresolved or automatic variable ($@, $<) becomes: an unknown program, not a computed command
const MAKE_UNRESOLVED = '__make_var__';
const MAKE_SHELL = /\$[({]shell\s/g;

// A recipe line with variables expanded and each `$(shell cmd)` as a line of its own; undefined once it outgrows the scan
function expandMakeVars(line: string, vars: Map<string, string>, spend: (bytes: number) => boolean): string[] | undefined {
  const shells: string[] = [];
  let out = line.replace(/\$\$/g, '\0');
  for (let depth = 0; depth < 5 && /\$[({]|\$[@<^*?%+|]/.test(out); depth++) {
    const before = out;
    const taken = takeShells(out, shells);
    // Sized per substitution: a thousand refs to a megabyte variable would overflow a string before the line could be measured
    let size = taken.length;
    let over = false;
    const sub = (ref: string, v: string) => ((over ||= (size += v.length - ref.length) > MAX_LINE * 4) ? '' : v);
    out = taken
      .replace(/\$[({]([A-Za-z_][\w]*)[)}]/g, (ref, name: string) => sub(ref, vars.get(name) ?? MAKE_BUILTINS.get(name) ?? MAKE_UNRESOLVED))
      .replace(/\$[@<^*?%+|]/g, (ref) => sub(ref, MAKE_UNRESOLVED));
    if (over || shells.length > MAX_RECIPE_LINES) return undefined;
    // A make function such as $(patsubst …) never resolves, so a pass that changed nothing ends the loop
    if (out === before) break;
    if (!spend(size)) return undefined;
  }
  return [out, ...shells].map((l) => l.replace(/\0/g, '$'));
}

// Each `$(shell cmd)` taken out as its own line and replaced by an unknown program; an unclosed one runs to the line's end
function takeShells(line: string, shells: string[]): string {
  let out = '';
  let i = 0;
  for (;;) {
    MAKE_SHELL.lastIndex = i;
    const m = MAKE_SHELL.exec(line);
    if (!m) return out + line.slice(i);
    const open = line[m.index + 1]!;
    const close = open === '(' ? ')' : '}';
    let j = m.index + m[0].length;
    for (let d = 1; j < line.length; j++) {
      if (line[j] === open) d++;
      else if (line[j] === close && --d === 0) break;
    }
    shells.push(line.slice(m.index + m[0].length, j));
    out += line.slice(i, m.index) + MAKE_UNRESOLVED;
    i = j + 1;
    if (i >= line.length) return out;
  }
}

function justDefault(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const m = /^@?([A-Za-z_][\w-]*)/.exec(line);
    if (m && /^[^:=]*:(?!=)/.test(line.slice(m[0].length))) return m[1];
  }
  return undefined;
}

function indentedBody(text: string, header: RegExp): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => header.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (!/^\s/.test(l) || !l.trim()) {
      if (l.trim()) break;
      continue;
    }
    out.push(l.trim().replace(/^[@-]+/, ''));
  }
  return out;
}

// The `cmds:` of one task in a Taskfile, read as text: `- <cmd>` or `- cmd: <cmd>` lines
function taskCmds(text: string, name: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^\\s+${escapeRe(name)}:\\s*$`).test(l));
  if (start < 0) return [];
  const indent = /^\s*/.exec(lines[start]!)![0].length;
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() && /^\s*/.exec(l)![0].length <= indent) break;
    const m = /^\s*-\s+(?:cmd:\s*)?(.+)$/.exec(l);
    if (m && !/^(task|deps):/.test(m[1]!)) out.push(m[1]!.replace(/^['"]|['"]$/g, ''));
  }
  return out;
}

function mageFiles(r: WorktreeReader): string[] {
  const out: string[] = [];
  if (r.exists(join(r.cwd, 'magefile.go'))) out.push('magefile.go');
  for (const f of r.listDir(join(r.cwd, 'magefiles'))) if (f.endsWith('.go')) out.push(join('magefiles', f));
  return out;
}

// String literals passed to sh.Run*/sh.Exec/sh.Output/exec.Command in the target's function, read as text
function mageCommands(text: string, target: string): string[] {
  const fn = new RegExp(`^func\\s+(?:\\([^)\\n]*\\)\\s*)?${escapeRe(target)}\\s*\\(`, 'im').exec(text);
  if (!fn) return [];
  const body = text.slice(fn.index, nextFunc(text, fn.index + fn[0].length));
  const out: string[] = [];
  for (const m of body.matchAll(/\b(?:sh\.(?:Run|RunV|RunWith|RunWithV|Exec|Output|OutputWith)|exec\.Command(?:Context)?)\s*\(([^)\n]*)\)/g)) {
    const lits = [...m[1]!.matchAll(/"((?:[^"\\]|\\.)*)"|`([^`]*)`/g)].map((l) => l[1] ?? l[2]!);
    if (lits.length) out.push(lits.join(' '));
  }
  return out;
}

function nextFunc(text: string, from: number): number {
  const m = /^func\s/m.exec(text.slice(from));
  return m ? from + m.index : text.length;
}

function base(word: string | undefined): string {
  return word?.split('/').pop() ?? '';
}

function ext(path: string): string {
  return path.split('.').pop() ?? '';
}

function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
