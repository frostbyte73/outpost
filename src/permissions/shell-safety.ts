// The second bar every Bash clause clears on top of matching a bash pattern: what a rule
// reads as one operand must actually reach the program as one operand, and the argv it
// forms must not carry an exec or a write the rule never described. Pure text analysis —
// it knows nothing about rules or scopes, because the weakness is in the command, not in
// whichever scope granted it: an action's own anchored `allowlist.json` rule leaks flags
// through `$X` exactly like a group's does.

import { matchRedirect, readWordAt, skipDoubleQuoted, splitShellClauses, stripLeadingAssignments } from './shell-split.js';

// True when the clause expands something outside quotes. Bash word-splits the value of an
// unquoted expansion, so `curl $X https://…` with `X='-o /etc/cron.d/pwn'` set by an earlier
// clause of the SAME Bash call reaches curl as two extra argv words — arbitrary flag
// injection into any allowlisted program, out of command text every anchored pattern reads
// as one harmless operand. `"$VAR"` passes exactly one word and is left alone; it can still
// carry a single `--flag=value`, which is why the anchored rules also refuse a leading `-`.
function hasUnquotedExpansion(clause: string): boolean {
  let i = 0;
  while (i < clause.length) {
    const c = clause[i];
    if (c === '\\') { i += 2; continue; }
    if (c === "'") { const e = clause.indexOf("'", i + 1); i = e < 0 ? clause.length : e + 1; continue; }
    if (c === '"') { i = skipDoubleQuoted(clause, i); continue; }
    if (c === '`') return true;
    if (c === '$' && /[A-Za-z_{(@*]/.test(clause.slice(i + 1).replace(/^(?:\\\n)+/, '')[0] ?? '')) return true;
    i++;
  }
  return false;
}

// Dequoted argv words for a clause, with the leading assignments and the redirections taken
// out. Approximate — an expansion survives as its literal text — but exact enough for flag
// matching, which is the whole point: `find . -delete`, `find . '-delete'`, `find . "-delete"`
// and `find . -de""lete` reach argv as one flag that a regex blocklist reads as four strings.
export function clauseArgv(clause: string, exact = false): string[] {
  return clauseWords(clause, exact).map((w) => w.text);
}

// What the shell may still do to a word's text: an expansion can turn it into an option, and an unquoted one splits
export interface ClauseWord {
  text: string;
  // It may start with what the text doesn't show: a leading expansion, or a `$'…'` string anywhere
  lead: boolean;
  unquoted: boolean;
  // Holds an expansion anywhere, quoted or not
  expands: boolean;
  // Expands to any number of words, zero included
  splat: boolean;
  // Holds unquoted glob or brace syntax, so the shell may turn it into other words
  globs: boolean;
  // May yield a word starting with `-` that its text doesn't show: a leading glob, brace or `~`
  dashable: boolean;
  // May expand to no word at all, shifting the words after it
  vanishes: boolean;
  // May expand to more than one word
  fanout: boolean;
  // Brace expansion copies an expansion in the word into each alternative, where it may lead
  braceExpands: boolean;
}

type Shape = Pick<ClauseWord, 'dashable' | 'vanishes' | 'fanout' | 'braceExpands'>;
// One character of a word's text: quoted or escaped, or part of an expansion, it is no glob or brace syntax
interface Mark { c: string; q: boolean; exp?: boolean }

const EXPANSION_AT = /^(?:\$[A-Za-z_{(@*0-9!]|`)/;
// `${!r}` is indirect, and `r` may name `a[@]`; `${!}` and `${!#}` are one word
const SPLAT_AT = /^\$(?:[@*]|\{[@*]|\{!(?![}#])|\{[A-Za-z_][A-Za-z0-9_]*(?:\[[@*]\]|[@*]))/;
// In double quotes `"$*"` and `"${a[*]}"` join into one word
const QUOTED_SPLAT_AT = /^\$(?:@|\{@|\{!(?![}#])|\{[A-Za-z_][A-Za-z0-9_]*(?:\[@\]|@))/;
// Stops at a nested `$`, which marks its own span, so no character is scanned twice
const EXPANSION_SPAN = /^\$\{[^}\s$]*\}?|^\$\(|^\$[A-Za-z_][A-Za-z0-9_]*|^\$.|^`/;

// bash drops a backslash-newline before it expands (`${a\<newline>[@]}` is `${a[@]}`); built once per clause so tests stay linear
function joinLines(body: string): { text: string; fromRaw: Int32Array; toRaw: Int32Array } {
  const fromRaw = new Int32Array(body.length + 1);
  const toRaw = new Int32Array(body.length + 1);
  const parts: string[] = [];
  let n = 0;
  for (let j = 0; j < body.length;) {
    fromRaw[j] = n;
    if (body[j] === '\\' && body[j + 1] === '\n') { fromRaw[j + 1] = n; j += 2; continue; }
    parts.push(body[j]!);
    toRaw[n++] = j++;
  }
  fromRaw[body.length] = n;
  toRaw[n] = body.length;
  return { text: parts.join(''), fromRaw, toRaw };
}

const syntax = (m: Mark | undefined, c: string) => m !== undefined && !m.q && !m.exp && m.c === c;

// A bracket set ends at the first unquoted `]` after its first member; anything unlistable (a range, class, negation or expansion) makes it loose
function parseSet(marks: readonly Mark[], start: number): { end: number; mayDash: boolean; multi: boolean } | undefined {
  let j = start + 1;
  let loose = syntax(marks[j], '!') || syntax(marks[j], '^');
  if (loose) j++;
  const members = new Set<string>();
  for (let first = true; j < marks.length; j++, first = false) {
    const m = marks[j]!;
    if (!first && syntax(m, ']')) return { end: j, mayDash: loose || members.has('-'), multi: loose || members.size > 1 };
    if (m.exp || (syntax(m, '[') && /^[:.=]$/.test(marks[j + 1]?.c ?? '') && syntax(marks[j + 1], marks[j + 1]!.c))) loose = true;
    else if (!first && syntax(m, '-') && j + 1 < marks.length && !syntax(marks[j + 1], ']')) loose = true;
    else members.add(m.c);
  }
  return undefined;
}

// Each brace expansion's opening index → whether an alternative is empty; a comma-less brace counts when it holds `..`
function braceExpansions(marks: readonly Mark[]): Map<number, boolean> {
  const found = new Map<number, boolean>();
  const open: { at: number; commas: number; empty: boolean; lastSep: number; dots: boolean }[] = [];
  for (let j = 0; j < marks.length; j++) {
    const m = marks[j]!;
    if (m.q || m.exp) continue;
    const top = open[open.length - 1];
    if (m.c === '{') open.push({ at: j, commas: 0, empty: false, lastSep: j, dots: false });
    else if (!top) continue;
    else if (m.c === ',') {
      if (j === top.lastSep + 1) top.empty = true;
      top.commas++;
      top.lastSep = j;
    } else if (m.c === '.' && syntax(marks[j + 1], '.')) top.dots = true;
    else if (m.c === '}') {
      open.pop();
      if (top.commas) found.set(top.at, top.empty || j === top.lastSep + 1);
      else if (top.dots) found.set(top.at, false);
    }
  }
  return found;
}

// Over-approximates: any leading brace counts as dashable, any glob may vanish under nullglob, and a stray `(` fails closed
function wordShape(marks: readonly Mark[]): Shape {
  const s: Shape = { dashable: false, vanishes: false, fanout: false, braceExpands: false };
  const glob = (at: number) => { s.vanishes = true; s.fanout = true; if (at === 0) s.dashable = true; };
  const braces = braceExpansions(marks);
  const expands = marks.some((x) => x.exp);
  // An unclosed set leaves no `]` to close a later one, so one miss ends the set search
  let setsLeft = true;
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i]!;
    if (m.q || m.exp) continue;
    if (m.c === '~' && i === 0) s.dashable = true;
    else if (m.c === '*' || m.c === '?') glob(i);
    // extglob's `+(…)`, `@(…)` and `!(…)`; `?(…)` and `*(…)` were globs already
    else if (m.c === '(') glob(i > 0 && /^[+@!]$/.test(marks[i - 1]!.c) && syntax(marks[i - 1], marks[i - 1]!.c) ? i - 1 : i);
    else if (m.c === '[' && setsLeft) {
      const set = parseSet(marks, i);
      if (!set) { setsLeft = false; continue; }
      s.vanishes = true;
      if (set.multi) s.fanout = true;
      // bash brace-expands before it globs, so a brace may rewrite the set (`[{a]x,-]X}` yields `[-]X`)
      if (i === 0 && (set.mayDash || marks.some((x) => syntax(x, '{')))) s.dashable = true;
      i = set.end;
    } else if (m.c === '{') {
      const empty = braces.get(i);
      if (empty === undefined) continue;
      s.fanout = true;
      if (i === 0) s.dashable = true;
      if (empty) s.vanishes = true;
      if (expands) s.braceExpands = true;
    }
  }
  return paramBraceLeaks(marks) ? { dashable: true, vanishes: true, fanout: true, braceExpands: true } : s;
}

// A `}` left as syntax after an unquoted `${` may close that expansion, not a brace (`{${a:-${b}},-X}`): shape unknown
function paramBraceLeaks(marks: readonly Mark[]): boolean {
  let param = false;
  for (let j = 0; j < marks.length; j++) {
    const m = marks[j]!;
    if (m.exp && !m.q && m.c === '$' && marks[j + 1]?.exp && marks[j + 1]!.c === '{') param = true;
    else if (param && syntax(m, '}')) return true;
  }
  return false;
}

// A nested word has lost its quotes, so a `]` that was quoted may now end a set early
export function shapeOfUnquoted(word: string): Shape {
  const s = wordShape([...word].map((c) => ({ c, q: false, exp: c === '$' || c === '`' })));
  return /[[\]]/.test(word) ? { ...s, vanishes: true, fanout: true, dashable: s.dashable || word.startsWith('[') } : s;
}
// Same matches as `\[[^\]]*\]` and `\{[^{}]*(?:,|\.\.)[^{}]*\}`, anchored so a run of unclosed `[` or `{,,,` isn't rescanned
export const GLOB_WORD = /[*?]|\[[^\][]*\]|\{[^{},.]*(?:\.(?!\.)[^{},.]*)*(?:,|\.\.)[^{}]*\}/;

export function clauseWords(clause: string, exact = false): ClauseWord[] {
  const body = stripLeadingAssignments(clause);
  const joined = joinLines(body);
  const joinedFrom = (raw: number) => joined.text.slice(joined.fromRaw[raw]);
  const words: ClauseWord[] = [];
  let cur = '';
  // The word's unquoted characters, with each quoted or escaped one masked, for spotting glob syntax
  let skel = '';
  let marks: Mark[] = [];
  let started = false;
  const none = () => ({ lead: false, unquoted: false, expands: false, splat: false, globs: false });
  let flags = none();
  let i = 0;
  let expUntil = 0;
  const reset = () => { cur = ''; skel = ''; marks = []; started = false; flags = none(); };
  const flush = () => {
    if (!started) return;
    words.push({ text: cur, ...flags, globs: GLOB_WORD.test(skel), ...wordShape(marks) });
    reset();
  };
  // Drops a redirect, operator and target, from the words no program sees
  const skipRedirect = (opLen: number) => {
    // Only bare unquoted digits (`2>`) are an fd; a quoted `'2'`, or digits before `&>` (bash ends the word at `&`), are an operand
    if (started && body[i] !== '&' && skel === cur && /^\d+$/.test(cur)) reset();
    flush();
    i += opLen;
    while (i < body.length && (body[i] === ' ' || body[i] === '\t' || (body[i] === '\\' && body[i + 1] === '\n'))) i += body[i] === '\\' ? 2 : 1;
    i += readWordAt(body, i).length;
  };
  while (i < body.length) {
    const c = body.charAt(i);
    if (c === '\\' && body[i + 1] === '\n') { i += 2; continue; }
    if (/\s/.test(c)) { flush(); i++; continue; }
    const redir = matchRedirect(body, i);
    if (redir) { skipRedirect(redir.len); continue; }
    // bash reads an unquoted `<` as an input redirect even mid-word; a word that already expands fails closed and may hide it inside `$(…)`
    if (c === '<' && body[i + 1] !== '(' && !flags.expands) {
      skipRedirect(/^(?:<<<|<<-|<<|<>|<&|<)/.exec(body.slice(i))![0].length);
      continue;
    }
    if (c === '\\' && i + 1 < body.length) { cur += body[i + 1]; skel += '\0'; marks.push({ c: body[i + 1]!, q: true }); started = true; i += 2; continue; }
    if (c === "'") {
      const e = body.indexOf("'", i + 1);
      const quoted = e < 0 ? body.slice(i + 1) : body.slice(i + 1, e);
      cur += quoted;
      for (const q of quoted) marks.push({ c: q, q: true });
      skel += '\0';
      started = true; i = e < 0 ? body.length : e + 1; continue;
    }
    if (c === '"') {
      const end = skipDoubleQuoted(body, i);
      const inner = body.slice(i + 1, Math.max(i + 1, end - 1));
      skel += '\0';
      // bash drops a backslash-newline, so an expansion after one still leads the word
      const leadAt = /^(?:\\\n)*/.exec(inner)![0].length;
      for (let k = 0; k < inner.length; k++) {
        if (inner[k] === '\\') { k++; continue; }
        if (inner[k] !== '$' && inner[k] !== '`') continue;
        const rest = joinedFrom(i + 1 + k);
        if (!EXPANSION_AT.test(rest)) continue;
        flags.expands = true;
        marks.push({ c: '$', q: true, exp: true });
        if (cur === '' && k === leadAt) flags.lead = true;
        if (QUOTED_SPLAT_AT.test(rest)) flags.splat = true;
      }
      // The shell drops a backslash in double quotes only before $ ` " \ or a newline; `exact` reads it that way
      const text = exact ? inner.replace(/\\([$`"\\\n])/g, (_, c: string) => (c === '\n' ? '' : c)) : inner.replace(/\\(.)/g, '$1');
      cur += text;
      for (const q of text) marks.push({ c: q, q: true });
      started = true; i = end; continue;
    }
    const ahead = c === '$' || c === '`' ? joinedFrom(i) : '';
    if ((c === '$' || c === '`') && EXPANSION_AT.test(ahead)) {
      flags.unquoted = true;
      flags.expands = true;
      if (cur === '') flags.lead = true;
      if (SPLAT_AT.test(ahead)) flags.splat = true;
      expUntil = joined.toRaw[joined.fromRaw[i]! + (EXPANSION_SPAN.exec(ahead)?.[0].length ?? 1)]!;
    } else if (c === '$' && /['"]/.test(ahead[1] ?? '')) {
      // The text keeps a `$` bash drops, so `--$'method'=DELETE` would not read as the option it is
      flags.lead = true;
      expUntil = i + 1;
    }
    marks.push({ c, q: false, exp: i < expUntil });
    cur += c; skel += c; started = true; i++;
  }
  flush();
  return words;
}

// argv[0] → the words that turn an otherwise read-shaped command into an exec or a write to
// a path nobody granted. `permissions: [read]` is eight actions' entire grant and is
// documented as "local file reads + git-read-only"; without this it was arbitrary code
// execution (`find -exec`, `git fetch --upload-pack`, `git -c core.pager`, `rg --pre`) and
// arbitrary file write (`sort -o`, `find -fprintf`, `git diff --output`, `find -delete`).
const DANGEROUS_FLAGS: Record<string, ReadonlyArray<string>> = {
  find: ['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'],
  sort: ['-o', '--output', '--compress-program'],
  tree: ['-o', '--output'],
  rg:   ['--pre', '--hostname-bin'],
  git:  ['--output', '--upload-pack', '--receive-pack', '--exec-path', '--open-files-in-pager'],
};
// Programs whose output-file short option clusters (`sort -uo out`, `sort -oout`).
const DANGEROUS_SHORT_O = new Set(['sort', 'tree']);
// Programs whose SECOND file operand is an output file (`uniq in out`, `xxd in out`), mapped
// to the options that consume the word after them so a flag value isn't counted as one.
const SECOND_OPERAND_WRITES: Record<string, ReadonlyArray<string>> = {
  uniq: ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars', '--group'],
  xxd:  ['-c', '-g', '-l', '-o', '-s'],
};
// git options that consume the following word, so the scan for the subcommand skips their value.
const GIT_LEVEL_VALUE_OPTS = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);
// `git branch` is in the read group for `--list`; these are its delete/rename/copy half.
const GIT_BRANCH_WRITES = new Set([
  '--delete', '--move', '--copy', '--set-upstream-to', '--unset-upstream', '--edit-description',
]);

function argvIsDangerous(argv: string[]): boolean {
  const prog = argv[0]?.split('/').pop() ?? '';
  const rest = argv.slice(1);
  const flags = DANGEROUS_FLAGS[prog];
  if (flags && rest.some((w) => flags.some((f) => w === f || w.startsWith(`${f}=`)))) return true;
  if (DANGEROUS_SHORT_O.has(prog) && rest.some((w) => /^-[A-Za-z]*o/.test(w))) return true;
  const valueOpts = SECOND_OPERAND_WRITES[prog];
  if (valueOpts) {
    let operands = 0;
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i]!;
      if (w.startsWith('-') && w.length > 1) { if (valueOpts.includes(w)) i++; continue; }
      operands++;
    }
    if (operands > 1) return true;
  }
  return prog === 'git' && gitArgvIsDangerous(rest);
}

// `-c` is only a git-level option before the subcommand, where it sets any config key for the
// run — core.pager, diff.external and core.sshCommand are all "run this program". After the
// subcommand it means something harmless (`git commit -c HEAD`), so the scan stops there.
function gitArgvIsDangerous(rest: string[]): boolean {
  let i = 0;
  for (; i < rest.length; i++) {
    const w = rest[i]!;
    if (!w.startsWith('-')) break;
    if (w === '-c' || w === '--config-env' || w.startsWith('--config-env=')) return true;
    if (GIT_LEVEL_VALUE_OPTS.has(w)) i++;
  }
  const sub = rest[i];
  const args = rest.slice(i + 1);
  if (sub === 'grep' && args.some((w) => /^-[A-Za-z]*O/.test(w))) return true;
  if (sub === 'branch' && args.some((w) => GIT_BRANCH_WRITES.has(w) || /^-[A-Za-z]*[dDmMcC]/.test(w))) return true;
  return false;
}

export function clausesShellSafe(cmd: string): boolean {
  return unsafeClauseReason(cmd) === null;
}

// The same verdict with the reason kept, for telling the user why no grant would help.
// Short enough to render in a pill next to the denied call.
export function unsafeClauseReason(cmd: string): string | null {
  const clauses = splitShellClauses(cmd);
  if (clauses === null) return 'the command does not parse';
  for (const c of clauses) {
    if (hasUnquotedExpansion(stripLeadingAssignments(c.text))) return 'an unquoted expansion in the command';
    if (argvIsDangerous(clauseArgv(c.text))) return 'an exec-or-write flag in the argv';
  }
  return null;
}
