// Coarse escalations read off what inline code names (a module, a function, a token), not from a grammar

import type { Lang } from './command-opts.js';

interface Presence {
  re: RegExp;
  reason: string;
  // A second pattern that must also appear somewhere in the code
  needs?: RegExp;
}

const OS_FN = String.raw`system|popen|exec\w*|spawn\w*`;
const SUBPROCESS_FN = 'run|call|check_call|check_output|Popen|getoutput|getstatusoutput';
const CP_FN = 'exec|execSync|spawn|spawnSync|execFile|execFileSync|fork';
const REPL = 'code opening a REPL that reads stdin';

const PRESENCE: Record<Lang, Presence[]> = {
  python: [
    { re: /\bsys\s*\.\s*modules\b|__subclasses__|__globals__|__builtins__|__loader__/, reason: 'python code reaching a module through interpreter internals' },
    // map(os.system, …), (os.system)(…) and f = os.system all call it under a name the sinks can't follow
    {
      re: new RegExp(String.raw`\b(os|posix)\s*\.\s*(${OS_FN})\b(?!\s*\()|\bsubprocess\s*\.\s*(${SUBPROCESS_FN})\b(?!\s*\()`),
      reason: 'python code passing a process function around uncalled',
    },
    { re: /\b(os|subprocess|posix)\s+\.|\b(os|subprocess|posix)\.\s+\w/, reason: 'python process call split around its dot' },
    { re: /\bbreakpoint\s*\(|\binteract\s*\(|\bset_trace\s*\(|\bInteractiveConsole\b|\bimport\s+(code|pdb)\b|\bfrom\s+(code|pdb)\s+import\b/, reason: REPL },
    { re: /\bpydoc\b/, reason: 'python pydoc, whose pagers run a shell command' },
  ],
  node: [
    { re: /\bgetBuiltinModule\b/, reason: 'node code loading a builtin module by name' },
    { re: /['"`]\s*data:/i, reason: 'node code loading a data: URL' },
    // No module name needs a backslash, and any escape (`\x64ata:`, `child\_process`, octal) hides it from every other row
    { re: /\b(require|import)\s*\(\s*['"`][^'"`]*\\|\b(from|import)\s*['"`][^'"`]*\\/, reason: 'node code loading a module named with escapes' },
    { re: /['"`](node:)?(repl|inspector)['"`]/, reason: REPL },
    {
      re: new RegExp(String.raw`\b(${CP_FN})\s*(\?\.|\.\s*(call|apply|bind)\b|\))`),
      needs: /child_process/,
      reason: 'node code calling a child_process function indirectly',
    },
    { re: /\\u\{?[0-9a-fA-F]/, needs: /child_process/, reason: 'node code with unicode escapes beside child_process' },
  ],
  ruby: [
    { re: /\bKernel\s*(\.|::)/, reason: 'ruby code calling Kernel explicitly' },
    { re: /\b(IO|Open3|Process)\s*::\s*[a-z_]/, reason: 'ruby process method called through ::' },
    { re: /\b(IO|File|URI)\s*(\.|::)\s*\w+\s*(?:\(\s*)?(['"]|%[qQ]?[^\w\s])\s*(\\?\||\\x7[cC]|\\174)/, reason: 'ruby IO call opening a pipe' },
    { re: /(\.|::)\s*(send|public_send|__send__)\b|\bmethod\s*\(\s*[:'"]/, reason: 'ruby method called by a computed name' },
  ],
  perl: [
    { re: /(['"]|\bqq?\s*[^\w\s])\s*(\\?\||\\x7[cC]|\\174)|\|\s*['")}\]>]/, needs: /\bopen\b/, reason: 'perl open with a pipe' },
    { re: /\bARGV\b/, reason: 'perl code touching @ARGV, whose names <> 2-arg-opens' },
    { re: /\breadpipe\b/, reason: 'perl readpipe' },
  ],
};

export function presenceHit(texts: readonly string[], lang: Lang): string | undefined {
  // NFKC folds fullwidth and mathematical letters into the ASCII names the patterns read
  if (lang === 'python' && texts.some((t) => t.normalize('NFKC') !== t)) return 'python code with characters NFKC rewrites';
  for (const p of PRESENCE[lang]) {
    if (texts.some((t) => p.re.test(t) && (!p.needs || p.needs.test(t)))) return p.reason;
  }
  return undefined;
}

const REPL_MODULES = new Set(['code', 'pdb', 'asyncio', '_pyrepl', 'ipdb', 'pudb', 'IPython', 'ptpython', 'bpython', 'idlelib']);
const RUNNER_MODULES = new Set(['runpy', 'cProfile', 'profile', 'trace']);

// `asyncio.__main__` and `idlelib.pyshell` open the same REPL as their package
export function isReplModule(name: string): boolean {
  return REPL_MODULES.has(name.split('.')[0]!);
}

export function isRunner(module: string): boolean {
  return RUNNER_MODULES.has(module);
}

// cProfile and profile take a boolean -m, clustered with other letters and maybe an attached value
// (`-mo/tmp/x`), and trace a --module abbreviated to --mo; either then runs its first positional as a
// module rather than a script, and runpy always does
function inModuleMode(module: string, words: readonly string[]): boolean {
  if (module === 'runpy') return true;
  if (module === 'trace') return words.some((w) => w.startsWith('--mo'));
  return words.some((w) => /^-([A-Za-z]+)/.exec(w)?.[1]!.includes('m') ?? false);
}

// In module mode any word may be the module, since the runner's own options aren't modelled
export function runnerReaches(module: string, words: readonly string[]): boolean {
  if (!isRunner(module) || !inModuleMode(module, words)) return false;
  return words.some((w) => {
    const name = w.replace(/^-m(?=.)/, '');
    return name === 'timeit' || isReplModule(name) || isRunner(name);
  });
}
