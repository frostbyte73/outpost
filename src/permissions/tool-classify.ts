// Deterministic classifier for what a tool call can do: no model call, no network guess,
// tables and verb heuristics only. It sits behind a security decision (what permission group
// a new MCP server's tools should land in), so every verdict has to be reproducible and
// reviewable by a human reading this file, not inferred at runtime.

import { splitShellClauses } from './shell-split.js';
import { GLOB_WORD, clauseArgv, clauseWords, shapeOfUnquoted } from './shell-safety.js';
import { COMPUTED_WORD, FIND_EXEC, XARGS_OPERAND, hiddenExternal, leadingAssignments, scanCode, type CodeLang, type WordInfo, type WriteCheck } from './inline-code.js';
import { COMMAND_WRAPPERS, FOREIGN_SHELLS, SHELLS, langOf } from './command-opts.js';
import { canonicalToolName, isMcpTool, legacyMcpSpelling } from '../runtime/tools.js';

export type ToolEffect = 'read' | 'local-write' | 'external-write' | 'interpreter' | 'unknown';

export interface ToolVerdict {
  effect: ToolEffect;
  reason: string;
}

const PLAIN_READ_TOOLS: ReadonlySet<string> = new Set([
  'file_read', 'file_glob', 'file_grep', 'file_list', 'notebook_read', 'web_fetch', 'web_search', 'tool_search',
]);

const PLAIN_LOCAL_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'file_write', 'file_edit', 'file_multi_edit', 'notebook_edit',
]);

// MCP tools known to write to a system outside this machine. Seeded from write-shape.ts's
// MCP_WRITE_PROBES (read, not imported — see the module-header note below) plus each vendor's
// other obvious mutating siblings, so a currently-hardcoded vendor's full write surface is
// covered, not just the one example per vendor that a probe corpus needs.
//
// This table is intentionally not exhaustive across every possible MCP server — a vendor
// outside this list gets no exact-match hit here at all, which is fine: it falls through to
// the read-verb-prefix check and then to `unknown`, never to a guessed `read`.
export const MCP_WRITE_TOOLS: readonly string[] = [
  // GitHub
  'mcp__github__merge_pull_request',
  'mcp__github__create_pull_request',
  'mcp__github__create_pull_request_with_copilot',
  'mcp__github__update_pull_request',
  'mcp__github__update_pull_request_branch',
  'mcp__github__create_or_update_file',
  'mcp__github__delete_file',
  'mcp__github__push_files',
  'mcp__github__create_branch',
  'mcp__github__create_repository',
  'mcp__github__fork_repository',
  'mcp__github__add_issue_comment',
  'mcp__github__add_comment_to_pending_review',
  'mcp__github__add_reply_to_pull_request_comment',
  'mcp__github__issue_write',
  'mcp__github__sub_issue_write',
  'mcp__github__pull_request_review_write',
  'mcp__github__assign_copilot_to_issue',
  'mcp__github__request_copilot_review',

  // Linear (save_* is Linear's upsert verb; several others were create/delete-shaped siblings)
  'mcp__claude_ai_Linear__save_issue',
  'mcp__claude_ai_Linear__save_comment',
  'mcp__claude_ai_Linear__save_document',
  'mcp__claude_ai_Linear__save_project',
  'mcp__claude_ai_Linear__save_milestone',
  'mcp__claude_ai_Linear__save_release',
  'mcp__claude_ai_Linear__save_release_note',
  'mcp__claude_ai_Linear__save_status_update',
  'mcp__claude_ai_Linear__save_customer',
  'mcp__claude_ai_Linear__save_customer_need',
  'mcp__claude_ai_Linear__save_diff_comment',
  'mcp__claude_ai_Linear__create_issue_label',
  'mcp__claude_ai_Linear__delete_comment',
  'mcp__claude_ai_Linear__delete_attachment',
  'mcp__claude_ai_Linear__delete_customer',
  'mcp__claude_ai_Linear__delete_customer_need',
  'mcp__claude_ai_Linear__delete_diff_comment',
  'mcp__claude_ai_Linear__delete_status_update',
  'mcp__claude_ai_Linear__merge_diff',
  'mcp__claude_ai_Linear__resolve_diff_thread',
  'mcp__claude_ai_Linear__submit_diff_review',

  // Slack
  'mcp__claude_ai_Slack__slack_send_message',
  'mcp__claude_ai_Slack__slack_send_message_draft',
  'mcp__claude_ai_Slack__slack_schedule_message',
  'mcp__claude_ai_Slack__slack_create_canvas',
  'mcp__claude_ai_Slack__slack_update_canvas',

  // Notion
  'mcp__claude_ai_Notion__notion-create-pages',
  'mcp__claude_ai_Notion__notion-update-page',
  'mcp__claude_ai_Notion__notion-create-database',
  'mcp__claude_ai_Notion__notion-update-data-source',
  'mcp__claude_ai_Notion__notion-create-comment',
  'mcp__claude_ai_Notion__notion-create-folder',
  'mcp__claude_ai_Notion__notion-update-folder',
  'mcp__claude_ai_Notion__notion-create-view',
  'mcp__claude_ai_Notion__notion-update-view',
  'mcp__claude_ai_Notion__notion-move-pages',
  'mcp__claude_ai_Notion__notion-duplicate-page',
  'mcp__claude_ai_Notion__notion-create-attachment',
  'mcp__claude_ai_Notion__notion-create-file-upload',

  // Grafana — including the verb-agnostic API proxy that reaches every dashboard/datasource
  // write behind one tool name (the Ship 2 audit finding: it cleared write-shape's probe lint
  // only because nobody had probed it yet).
  'mcp__grafana__update_dashboard',
  'mcp__grafana__create_datasource',
  'mcp__grafana__update_datasource',
  'mcp__grafana__create_folder',
  'mcp__grafana__create_annotation',
  'mcp__grafana__update_annotation',
  'mcp__grafana__create_incident',
  'mcp__grafana__add_activity_to_incident',
  'mcp__grafana__create_snapshot',
  'mcp__grafana__delete_snapshot',
  'mcp__grafana__alerting_manage_rules',
  'mcp__grafana__alerting_manage_routing',
  'mcp__grafana__install_plugin',
  'mcp__grafana__grafana_api_request',

  // incident.io — reached as a claude.ai connector, so the prefix is the connector's display
  // name with `.` and ` ` folded to `_`, not the `incident-io` a local mcpServers entry gave.
  'mcp__claude_ai_incident_io__incident_create',
  'mcp__claude_ai_incident_io__incident_update',
  'mcp__claude_ai_incident_io__alert_attach',
  'mcp__claude_ai_incident_io__alert_detach',
  'mcp__claude_ai_incident_io__follow_up_create',
  'mcp__claude_ai_incident_io__follow_up_update',
  'mcp__claude_ai_incident_io__escalation_respond',
];

const MCP_WRITE_TOOL_SET: ReadonlySet<string> = new Set(MCP_WRITE_TOOLS);

// Mirrors the anchored read-verb prefixes `pull` already grants in
// config/permission-groups.default.json, so a tool this classifier calls `read` is one the
// existing groups would also have granted as a read. Bare verbs, not literal prefixes: a verb
// must be followed by `_`/`-` or be the entire local name (see matchReadVerb) — a naive
// `startsWith('get_')`-style check would also have let `get_or_create_issue` and
// `search_and_replace` (real compound tool names) read as `read`, which is the bug this whole
// rework closes. See `containsMutationVerb` for the second half of the fix: even a genuine
// verb-prefix match is refused if what follows it names a mutation.
const BASE_READ_VERBS: readonly string[] = ['get', 'list', 'search', 'query', 'find', 'analyze', 'fetch', 'read'];

// Verbs that mean this tool mutates something, checked against a tool's ENTIRE local name once
// a read-verb prefix/suffix has matched — never just the fragment left over after stripping a
// verb or a vendor echo off, since either strip can discard the very segment that names the
// mutation (see the whole-`local`-name scan in classifyTool). `replace` is not one of the
// vendor patterns this table was originally seeded from, but a compound name like
// `search_and_replace` needs it caught the same way `search_and_delete` would be — the fixed
// list is a floor, not a ceiling; add to it rather than assume an unscanned segment is safe.
const MUTATION_VERBS: readonly string[] = [
  'create', 'update', 'delete', 'remove', 'write', 'set', 'send', 'merge', 'push',
  'close', 'archive', 'revoke', 'save', 'post', 'patch', 'upsert', 'modify', 'rename',
  'move', 'duplicate', 'dispatch', 'trigger', 'execute', 'apply', 'install', 'upload', 'replace',
];
const MUTATION_VERB_RE = new RegExp(`\\b(?:${MUTATION_VERBS.join('|')})\\b`, 'i');

function containsMutationVerb(segment: string): boolean {
  return MUTATION_VERB_RE.test(segment.replace(/[-_]/g, ' '));
}

// Splits `mcp__<vendor>__<tool>` into its vendor and tool parts. Some vendors (Notion) echo
// their own name as a literal prefix of every tool name (`notion-fetch`, `notion-search`) —
// stripping that echo is what lets `notion-fetch` match the bare `fetch` verb below instead of
// falling through to `unknown` for looking like it starts with "notion-" instead of a verb.
function mcpParts(toolName: string): { vendor: string; local: string } {
  const rest = toolName.slice('mcp__'.length);
  const sepIdx = rest.indexOf('__');
  return sepIdx === -1
    ? { vendor: '', local: rest }
    : { vendor: rest.slice(0, sepIdx), local: rest.slice(sepIdx + 2) };
}

// Strips a vendor's own name off the front of a tool's local name when the vendor echoes it
// there (Notion's `notion-fetch`/`notion-search`). This ONLY decides whether a read-verb
// prefix/suffix matches — the mutation-verb scan in classifyTool always runs against the
// pre-strip `local` name, specifically so a vendor whose own name is a mutation verb
// (`merge`/`push`/`update`/`delete`/`create` self-prefixing the same way) can't have that
// verb discarded by this function before anything checks it.
function stripVendorEcho(vendor: string, local: string): string {
  // A claude.ai connector is namespaced `claude_ai_Notion`, but its tools echo only `notion`
  const echo = vendor.replace(/^claude_ai_/, '').toLowerCase();
  const lower = local.toLowerCase();
  if (echo && (lower.startsWith(`${echo}-`) || lower.startsWith(`${echo}_`))) {
    return local.slice(echo.length + 1);
  }
  return local;
}

// A verb match requires the verb to be the whole (post-echo-strip) local name, or to be
// followed by `_`/`-` — never just a text prefix. That's what keeps `get_or_create_issue` from
// matching `get` as cleanly as `get_issue` does; both match here as a prefix, and it's the
// whole-name mutation-verb scan in classifyTool — not anything derived from this function —
// that then tells them apart.
function matchesReadVerbPrefix(text: string): boolean {
  const lower = text.toLowerCase();
  return BASE_READ_VERBS.some((verb) =>
    lower === verb || (lower.startsWith(verb) && (lower[verb.length] === '_' || lower[verb.length] === '-')));
}

// A hostile or sloppy MCP server's description must never be trusted to grant `read` — only
// to escalate an otherwise-`unknown` tool toward `external-write` when it plainly announces a
// mutation. "reads data" on a tool named `delete_everything` must stay `unknown`, not become
// `read`; there is no path in this function that produces `read` from a description at all.
const DESCRIBES_WRITE_RE =
  /\b(creates?|updates?|deletes?|removes?|writes?|modifies?|modified|sends?|posts?|publishe[sd]?|merges?|pushe[sd]?|uploads?|destroys?|patche[sd]?|puts?)\b/i;

export function classifyTool(toolName: string, description?: string): ToolVerdict {
  const tool = canonicalToolName(toolName);
  if (PLAIN_READ_TOOLS.has(tool)) {
    return { effect: 'read', reason: `${toolName} is a built-in read-only tool` };
  }
  if (PLAIN_LOCAL_WRITE_TOOLS.has(tool)) {
    return { effect: 'local-write', reason: `${toolName} is a built-in local-write tool` };
  }
  if (tool === 'shell') {
    return { effect: 'interpreter', reason: 'Bash executes an arbitrary shell command' };
  }

  const mcpName = legacyMcpSpelling(tool);
  if (MCP_WRITE_TOOL_SET.has(mcpName)) {
    return { effect: 'external-write', reason: `${toolName} is a known external-write MCP tool` };
  }

  if (isMcpTool(tool)) {
    const { vendor, local } = mcpParts(mcpName);
    const verbPart = stripVendorEcho(vendor, local);

    const prefixMatch = matchesReadVerbPrefix(verbPart);
    const lowerVerbPart = verbPart.toLowerCase();
    const suffix = lowerVerbPart.endsWith('_show') ? '_show' : lowerVerbPart.endsWith('_list') ? '_list' : null;

    if (prefixMatch || suffix) {
      // Scan the ORIGINAL, unstripped `local` name — never just the post-strip `verbPart` (or
      // a fragment of it). `stripVendorEcho` discards the vendor-echo segment before this point,
      // so a mutation-verb scan limited to what's left can't see it: a vendor literally named
      // `merge`/`push`/`update`/`delete`/`create` that self-prefixes Notion-style
      // (`merge_get_status`, `push_get_status`) would otherwise have its own name's mutation
      // semantics stripped away right along with the echo. Scanning the whole name means no
      // segment removed by normalisation can carry a mutation verb out of view.
      if (containsMutationVerb(local)) {
        return {
          effect: 'unknown',
          reason: `${toolName} has a read-verb prefix/suffix but its full name ("${local}") `
            + 'names a mutation — refusing to guess read for a compound or vendor-echoed tool name',
        };
      }
      return {
        effect: 'read',
        reason: `${toolName} matches a known read-verb ${prefixMatch ? 'prefix' : 'suffix'}`,
      };
    }
  }

  // Fallback: do not guess beyond the tables above. A wrong `read` here becomes an ungated
  // external write later — the exact failure this classifier exists to prevent — so an
  // unrecognized tool stays `unknown` unless its description plainly escalates it.
  if (description && DESCRIBES_WRITE_RE.test(description)) {
    return {
      effect: 'external-write',
      reason: `${toolName} is unrecognized but its description names a mutation: "${description}"`,
    };
  }
  return { effect: 'unknown', reason: `${toolName} is not in any known table` };
}

const BUILTINS_UNKNOWN: ReadonlySet<string> = new Set([
  'cd', 'env', 'export', 'if', 'true', 'func', 'command', 'echo', 'source', 'set',
]);

const INTERPRETERS: ReadonlySet<string> = new Set([
  'python', 'python3', 'node', 'nodejs', 'ruby', 'perl', 'php', 'osascript',
  'bash', 'sh', 'zsh', 'deno', 'bun', 'sqlite3', 'awk', 'gawk',
]);

const LOCAL_WRITE_BINARIES: ReadonlySet<string> = new Set([
  'mkdir', 'mv', 'cp', 'touch', 'rm', 'rmdir', 'ln', 'chmod',
]);

const READ_BINARIES: ReadonlySet<string> = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'wc', 'stat', 'file', 'du',
  'pwd', 'whoami', 'date', 'printenv', 'which', 'type', 'tree', 'sort', 'uniq',
  'cut', 'comm', 'diff', 'cmp', 'column', 'basename', 'dirname', 'realpath', 'nl', 'xxd', 'od',
]);

const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status', 'log', 'diff', 'show', 'blame', 'branch', 'remote', 'config', 'fetch',
  'rev-parse', 'merge-base', 'ls-files', 'ls-tree', 'cat-file', 'describe', 'shortlog',
  'show-ref', 'grep',
]);

const GIT_LOCAL_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'commit', 'add', 'rm', 'mv', 'checkout', 'merge', 'stash', 'reset', 'restore',
  'cherry-pick', 'revert', 'clean', 'switch', 'apply', 'rebase', 'tag',
]);

function classifyGit(toks: string[]): ToolVerdict {
  const sub = toks[1];
  if (sub === 'push') return { effect: 'external-write', reason: 'git push writes to a remote' };
  if (sub && GIT_READ_SUBCOMMANDS.has(sub)) {
    return { effect: 'read', reason: `git ${sub} is read-only` };
  }
  if (sub && GIT_LOCAL_WRITE_SUBCOMMANDS.has(sub)) {
    return { effect: 'local-write', reason: `git ${sub} mutates the local repo/worktree` };
  }
  return { effect: 'unknown', reason: 'unrecognized git subcommand' };
}

const GH_READ_SUBCOMMAND_PAIRS: ReadonlySet<string> = new Set([
  'pr view', 'pr list', 'pr checks', 'pr diff', 'pr status',
  'run view', 'run list', 'run watch',
  'workflow view', 'workflow list',
  'repo view', 'issue view', 'issue list',
  'release view', 'release list', 'label list', 'cache list',
]);

const GH_WRITE_SUBCOMMAND_PAIRS: ReadonlySet<string> = new Set([
  'pr merge', 'pr create', 'pr comment', 'pr review', 'pr edit', 'pr close', 'pr ready',
  'issue create', 'issue comment', 'issue close',
  'release create', 'repo create', 'repo delete',
  'secret set', 'workflow run', 'cache delete',
]);

function classifyGh(toks: string[], text: string, argv: string[], info?: readonly WordInfo[]): ToolVerdict {
  const sub = toks[1];
  if (sub === 'search' || sub === 'browse') {
    return { effect: 'read', reason: `gh ${sub} is read-only` };
  }
  if (sub === 'api') {
    if (/(?:-X|--method)\s+(POST|PUT|PATCH|DELETE)/i.test(text)) {
      return { effect: 'external-write', reason: 'gh api names a non-GET HTTP method' };
    }
    return ghApiRequest(argv, info);
  }
  const pair = toks.slice(1, 3).join(' ');
  if (GH_READ_SUBCOMMAND_PAIRS.has(pair)) {
    return { effect: 'read', reason: `gh ${pair} is read-only` };
  }
  if (GH_WRITE_SUBCOMMAND_PAIRS.has(pair)) {
    return { effect: 'external-write', reason: `gh ${pair} mutates GitHub` };
  }
  return { effect: 'unknown', reason: 'unrecognized gh subcommand' };
}

const GH_API_BODY_OPTS = new Set(['-f', '-F', '--field', '--raw-field', '--input']);
const GH_API_VALUED_OPTS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '--cache', '--hostname', '-p', '--preview']);
const GH_API_BOOLEAN_LETTERS = 'ih';
const GH_API_VALUED_LETTERS = 'fFHpqtX';

// A nested word has lost its quotes, so any expansion in it counts as unquoted; an xargs -I stand-in inside a word is one argument
function guessedInfo(word: string): WordInfo {
  return {
    lead: /^[$`]/.test(word) || word.startsWith(XARGS_OPERAND),
    unquoted: /[$`]/.test(word),
    expands: /[$`]/.test(word),
    splat: /\$\{?!?[@*]|\[[@*]\]/.test(word) || word === XARGS_OPERAND,
    globs: GLOB_WORD.test(word),
    ...shapeOfUnquoted(word),
  };
}

const NO_EXPANSION: WordInfo = {
  lead: false, unquoted: false, expands: false, splat: false, globs: false,
  dashable: false, vanishes: false, fanout: false, braceExpands: false,
};

const GH_API_EXPANDS: ToolVerdict = { effect: 'external-write', reason: 'gh api argument may expand into an option' };
const GH_API_REQUEST_OPT = /^(?:--(?:method|field|raw-field|input|header)(?:=|$)|-[ih]*[XfFH])/;
const PLAIN_EXPANSION = /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/;
const MAX_VANISHING = 3;

function ghApiRequest(argv: string[], info?: readonly WordInfo[]): ToolVerdict {
  return ghApiReadings(argv, argv.map((w, k) => info?.[k] ?? guessedInfo(w)));
}

// A word that may expand to nothing shifts every later word left (`-H {,} -H -XDELETE`)
function ghApiReadings(argv: string[], infos: readonly WordInfo[]): ToolVerdict {
  const vanishing = infos.map((_, k) => k).filter((k) => k >= 2 && infos[k]!.vanishes);
  if (vanishing.length > MAX_VANISHING) return GH_API_EXPANDS;
  return vanishing.reduce((worst, k) => {
    const shifted = ghApiReadings(argv.filter((_, j) => j !== k), infos.filter((_, j) => j !== k));
    return EFFECT_SEVERITY[shifted.effect] > EFFECT_SEVERITY[worst.effect] ? shifted : worst;
  }, ghApiScan(argv, (k) => infos[k]!));
}

const loneCandidate = (text: string, w: WordInfo) => w.expands && !w.unquoted && PLAIN_EXPANSION.test(text);
const shaky = (w: WordInfo) => w.splat || w.unquoted || w.fanout || w.lead;
// A brace in an option word copies its `-` into every alternative (`-X{GET,DELETE}`)
const optionFansOut = (text: string, w: WordInfo) => text.startsWith('-') && w.fanout;

// pflag keeps the last method; gh POSTs fields or --input unless that method is GET, and always for graphql
function ghApiScan(argv: string[], at: (k: number) => WordInfo): ToolVerdict {
  // A quoted value stays one word; an unquoted one may split into an option after it
  const valueExpands = (k: number) =>
    k < argv.length && (at(k).splat || at(k).unquoted || at(k).dashable || at(k).braceExpands || optionFansOut(argv[k]!, at(k))
      // a glob after a leading expansion (`"$X"*`) may match a `-` name
      || (at(k).lead && (at(k).fanout || at(k).vanishes)));
  let method: string | undefined;
  let sendsBody = false;
  let graphql = false;
  let endpointSeen = false;
  let lone: number | undefined;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      graphql ||= argv.slice(i + 1).some((w, k) => {
        const f = at(i + 1 + k);
        return w === 'graphql' || f.lead || f.unquoted || f.splat || f.vanishes || f.fanout || f.braceExpands;
      });
      break;
    }
    // find fills a `{}` anywhere in a word (`{}DELETE` may become `-XDELETE`)
    if (at(i).splat || at(i).dashable || at(i).braceExpands || optionFansOut(a, at(i)) || a.includes('{}')) return GH_API_EXPANDS;
    if (at(i).lead) {
      if (lone !== undefined || !loneCandidate(a, at(i))) return GH_API_EXPANDS;
      lone = i;
    }
    if (!a.startsWith('-') || a === '-') {
      // The endpoint keeps `repos/$R/pulls` a read, though a value of R holding spaces could still split it
      if (at(i).unquoted && endpointSeen) return GH_API_EXPANDS;
      endpointSeen = true;
      // A glob with no `/` may match a file named graphql
      graphql ||= a === 'graphql' || ((at(i).vanishes || at(i).fanout) && !a.includes('/'));
      continue;
    }
    if (at(i).unquoted) return GH_API_EXPANDS;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      // `--"$E"`, find's and xargs -I's `--{}`, or a glob (`--[m]ethod`) completes the name at run time, so it may be --method=DELETE
      if (/[$`[*?{]/.test(name) || name.includes(XARGS_OPERAND)) return GH_API_EXPANDS;
      const value = eq < 0 ? argv[i + 1] : a.slice(eq + 1);
      if (name === '--method') method = value;
      else if (GH_API_BODY_OPTS.has(name)) sendsBody = true;
      else if (!GH_API_VALUED_OPTS.has(name)) continue;
      if (eq < 0) {
        if (valueExpands(i + 1)) return GH_API_EXPANDS;
        i++;
      }
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j]!;
      // The letters an expansion or glob supplies to a cluster (`-i"$X"`, `-[X]DELETE`) are unknown until it runs
      if ('$`[*?{'.includes(c) || a.startsWith(XARGS_OPERAND, j)) return GH_API_EXPANDS;
      if (GH_API_BOOLEAN_LETTERS.includes(c)) {
        // pflag gives a boolean shorthand an attached `=value` (`-i=false`)
        if (a[j + 1] === '=') break;
        continue;
      }
      // An unknown letter might take the rest of the word as a body, so it counts as one
      if (!GH_API_VALUED_LETTERS.includes(c)) { sendsBody = true; break; }
      const attached = a.slice(j + 1);
      // and strips one `=` before a valued shorthand's attached value (`-X=GET`)
      const value = attached ? attached.replace(/^=/, '') : argv[i + 1];
      if (c === 'X') method = value;
      sendsBody ||= c === 'f' || c === 'F';
      if (!attached) {
        if (valueExpands(i + 1)) return GH_API_EXPANDS;
        i++;
      }
      break;
    }
  }
  // Beside it only `-` options, so whatever the expansion becomes, no word is left to be the endpoint (a bare valued option takes another option)
  if (lone !== undefined && argv.slice(2).some((w, k) => k + 2 !== lone
    && (!w.startsWith('-') || w === '-' || w === '--' || GH_API_REQUEST_OPT.test(w) || shaky(at(k + 2))))) return GH_API_EXPANDS;
  const isGet = method?.toUpperCase() === 'GET';
  if (method !== undefined && !isGet) return { effect: 'external-write', reason: `gh api names the ${method} method` };
  if (sendsBody && (!isGet || graphql)) return { effect: 'external-write', reason: 'gh api sends fields or --input as a POST' };
  return { effect: 'read', reason: lone === undefined ? 'gh api defaults to GET' : 'gh api with a lone quoted endpoint defaults to GET' };
}

const CURL_WRITE_FLAGS_RE =
  /(?:^|\s)(?:-d\b|--data\b|--data-raw\b|--data-binary\b|--data-urlencode\b|-F\b|--form\b|-T\b|--upload-file\b)/;
const CURL_OUTPUT_FLAGS_RE = /(?:^|\s)(?:-o\b|--output\b|-O\b)/;

// An option's value can look like `-X` too, so every candidate is kept and any that isn't GET counts
function curlMethods(text: string, words: string[] | undefined, scan: boolean): string[] {
  const found: string[] = [];
  const scanned = scan ? /(?:-X|--request)\s+(\S+)/i.exec(text)?.[1] : undefined;
  if (scanned !== undefined) found.push(scanned);
  words?.forEach((w, i) => {
    if (w === '--request' || /^-(?!-)[A-Za-z#]*X$/.test(w)) found.push(words[i + 1] ?? '');
    else if (w.startsWith('--request=')) found.push(w.slice('--request='.length));
    else {
      // `-sXDELETE`: X takes the rest of a cluster of boolean letters, where a valued one like -H would have taken it first
      const m = /^-(?!-)[sSkLfivIgGqN#0-46lnpRjOJaBMVZ:]*X(.+)$/.exec(w);
      if (m) found.push(m[1]!);
    }
  });
  return found;
}

function classifyCurl(text: string, words: string[] | undefined, scan: boolean): ToolVerdict {
  const method = curlMethods(text, words, scan).find((m) => !/^GET$/i.test(m));
  if (method !== undefined) {
    return { effect: 'external-write', reason: `names a non-GET method (${method})` };
  }
  if (CURL_WRITE_FLAGS_RE.test(text)) {
    return { effect: 'external-write', reason: 'sends a request body to a remote host' };
  }
  if (CURL_OUTPUT_FLAGS_RE.test(text)) {
    return { effect: 'local-write', reason: 'writes the response to a local file' };
  }
  return { effect: 'read', reason: 'plain fetch with no write-shaped flags' };
}

function classifyNodePkg(toks: string[], binary: string): ToolVerdict {
  const sub = toks[1];
  if (sub === 'publish') {
    return { effect: 'external-write', reason: `${binary} publish uploads a package` };
  }
  if (sub) return { effect: 'local-write', reason: `${binary} ${sub} mutates the local project` };
  return { effect: 'unknown', reason: `bare ${binary} invocation` };
}

function classifyDocker(toks: string[]): ToolVerdict {
  if (toks[1] === 'push') return { effect: 'external-write', reason: 'docker push uploads an image' };
  return { effect: 'unknown', reason: 'unrecognized docker subcommand' };
}

const KUBECTL_READ: ReadonlySet<string> = new Set([
  'get', 'describe', 'logs', 'top', 'version', 'api-resources', 'api-versions',
]);
const KUBECTL_WRITE: ReadonlySet<string> = new Set([
  'apply', 'delete', 'create', 'replace', 'patch', 'scale', 'rollout', 'expose',
]);

function classifyKubectl(toks: string[]): ToolVerdict {
  const sub = toks[1];
  if (sub === 'config' && toks[2] === 'view') {
    return { effect: 'read', reason: 'kubectl config view is read-only' };
  }
  if (sub && KUBECTL_READ.has(sub)) return { effect: 'read', reason: `kubectl ${sub} is read-only` };
  if (sub && KUBECTL_WRITE.has(sub)) {
    return { effect: 'external-write', reason: `kubectl ${sub} mutates the cluster` };
  }
  return { effect: 'unknown', reason: 'unrecognized kubectl subcommand' };
}

const HELM_READ: ReadonlySet<string> = new Set(['list', 'get', 'status', 'show']);
const HELM_WRITE: ReadonlySet<string> = new Set(['install', 'upgrade', 'uninstall', 'delete']);

function classifyHelm(toks: string[]): ToolVerdict {
  const sub = toks[1];
  if (sub && HELM_READ.has(sub)) return { effect: 'read', reason: `helm ${sub} is read-only` };
  if (sub && HELM_WRITE.has(sub)) {
    return { effect: 'external-write', reason: `helm ${sub} mutates the cluster` };
  }
  return { effect: 'unknown', reason: 'unrecognized helm subcommand' };
}

const TERRAFORM_READ: ReadonlySet<string> = new Set(['plan', 'validate', 'fmt', 'show']);
const TERRAFORM_WRITE: ReadonlySet<string> = new Set(['apply', 'destroy']);

function classifyTerraform(toks: string[]): ToolVerdict {
  const sub = toks[1];
  if (sub && TERRAFORM_READ.has(sub)) return { effect: 'read', reason: `terraform ${sub} is read-only` };
  if (sub && TERRAFORM_WRITE.has(sub)) {
    return { effect: 'external-write', reason: `terraform ${sub} mutates infrastructure` };
  }
  return { effect: 'unknown', reason: 'unrecognized terraform subcommand' };
}

function firstToken(text: string): string {
  const m = /^\s*(\S+)/.exec(text);
  return m ? m[1]! : '';
}

function binaryOf(text: string): string {
  const tok = firstToken(text);
  return tok.split('/').pop() ?? tok;
}

// binaryOf takes the basename, which is right for classification — `/usr/bin/git push` is git.
// It is wrong for identifying a shell builtin, and routes/actions.ts's shellArtifactVerdict
// needs the latter: `cd`/`export`/`true` have no on-disk form at all, so `./cd payload` is
// necessarily some other executable wearing the name, and `./echo` is not the shell's echo
// either. Basename-matching there let `cd /tmp && ./cd payload` read as two artifacts and
// silently auto-dismiss an opaque local script. Anything that isn't a bare word — a path, a
// quoted or escaped spelling, a variable — is not the builtin, so this answers '' and the
// caller's whitelist rejects it.
const BARE_WORD = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export function bareBuiltinOf(text: string): string {
  const tok = firstToken(text);
  return BARE_WORD.test(tok) ? tok : '';
}

// Scripts nested past this depth fail closed rather than be read
const MAX_DEPTH = 4;
const LEADING_ASSIGNMENT = /^\s*[A-Za-z_][A-Za-z0-9_]*=/;
// Only the shell parsing this clause takes NAME+=value
const SHELL_LEADING_ASSIGNMENT = /^\s*[A-Za-z_][A-Za-z0-9_]*\+?=/;

interface Reading {
  // A backslash the shell keeps in double quotes was dropped on the way here, so an unsplittable script may be that misreading
  loose: boolean;
  code: boolean;
  // The exact reading of a clause holding `\` and `"`, where a literal's backslashes reach the language, which reads its own escapes
  decodes?: true;
}

function classifyClause(text: string, depth: number, loose: boolean): ToolVerdict {
  // The tables read raw words, so `\gh` is also read as the shell hands it over: exactly, keeping the backslash of `"g\h"`
  const info = clauseWords(text, true);
  const words = info.map((w) => w.text);
  const raw = baseVerdict(text, words, 'raw', info);
  const dequoted = baseVerdict(words.join(' '), words, 'dequoted', info);
  const base = EFFECT_SEVERITY[dequoted.effect] > EFFECT_SEVERITY[raw.effect] ? dequoted : raw;
  const assigned = SHELL_LEADING_ASSIGNMENT.test(text);
  if (!text.includes('\\') || !text.includes('"')) return escalate(base, clauseArgv(text), depth, assigned, { loose, code: true }, info);
  // Inline code is scanned on both readings: the loose one drops the backslash of a `\x67` the interpreter decodes
  const looseVerdict = escalate(base, clauseArgv(text), depth, assigned, { loose: true, code: true }, info);
  const exact = escalate(base, words, depth, assigned, { loose, code: true, decodes: true }, info);
  let worst = EFFECT_SEVERITY[exact.effect] > EFFECT_SEVERITY[looseVerdict.effect] ? exact : looseVerdict;
  // bash drops a backslash-newline inside double quotes, which the loose reading keeps
  if (text.includes('\\\n')) {
    const joined = escalate(base, clauseArgv(text.replace(/\\\n/g, '')), depth, assigned, { loose: true, code: true }, info);
    if (EFFECT_SEVERITY[joined.effect] > EFFECT_SEVERITY[worst.effect]) worst = joined;
  }
  return worst;
}

// A hidden write only ever raises a verdict to external-write; `info` is `argv`'s quoting when still the clause's own
function escalate(base: ToolVerdict, argv: string[], depth: number, assigned: boolean, read: Reading, info?: readonly WordInfo[]): ToolVerdict {
  if (base.effect === 'external-write') return base;
  const aligned = info?.length === argv.length ? info : undefined;
  // A nested script's command word is expanded only when it runs
  if (depth > 0 && (COMPUTED_WORD.test(argv[0] ?? '') || (aligned?.[0] ?? guessedInfo(argv[0] ?? '')).globs)) {
    return { effect: 'external-write', reason: 'command computed at run time' };
  }
  if (depth >= MAX_DEPTH) return unwraps(argv) ? { effect: 'external-write', reason: 'nested past the depth cap' } : base;
  const check = writeCheckAt(depth, read, argv, aligned);
  // The table read a leading NAME=value as the program, and clauseArgv has dropped the safe ones
  const hit = assigned ? assignedHit(argv, check) : hiddenExternal(argv, check);
  return hit ? { effect: 'external-write', reason: hit } : base;
}

// Read past its NAME+=value words as bash does, and whole as dash does (it runs `A+=1/gh` as a path)
function assignedHit(argv: string[], check: WriteCheck): string | undefined {
  const lead = leadingAssignments(argv);
  if (lead.hit) return lead.hit;
  return (lead.next > 0 ? check.peeled(argv.slice(lead.next)) : undefined) ?? check.peeled(argv);
}

function unwraps(argv: string[]): boolean {
  return [LEADING_ASSIGNMENT, SHELL_LEADING_ASSIGNMENT].some((re) => commandUnwraps(argv, argv.find((w) => !re.test(w)) ?? ''));
}

function commandUnwraps(argv: string[], word: string): boolean {
  const prog = word.split('/').pop() ?? '';
  return COMMAND_WRAPPERS.has(prog) || SHELLS.has(prog) || FOREIGN_SHELLS.has(prog) || langOf(prog) !== undefined
    || prog === 'eval' || word === 'source' || word === '.' || (prog === 'find' && argv.some((w) => FIND_EXEC.has(w)));
}

// An argv stays an array: joined and split again, a multi-word argument like a -c script falls apart
function writeCheckAt(depth: number, read: Reading, outer: string[], outerInfo?: readonly WordInfo[]): WriteCheck {
  const reason = (v: ToolVerdict) => (v.effect === 'external-write' ? v.reason : undefined);
  const sliceInfo = (argv: string[], at: number) =>
    (outerInfo && at >= 0 && argv.every((w, k) => w === outer[at + k]) ? outerInfo.slice(at, at + argv.length) : undefined);
  // xargs -I substitutes one whole argument and appends none, so its stand-in may be an option but never splits
  const replacedInfo = (argv: string[]) => {
    const cmd = argv.slice(0, -1);
    const off = outer.length - cmd.length;
    const aligned = outerInfo && off >= 0 && cmd.every((w, k) => w === outer[off + k] || w.includes(XARGS_OPERAND));
    return [...cmd.map((w, k): WordInfo => {
      const base = aligned && outerInfo ? outerInfo[off + k]! : guessedInfo(w);
      return { ...base, lead: base.lead || w.startsWith(XARGS_OPERAND), splat: base.splat && w !== XARGS_OPERAND };
    }), NO_EXPANSION];
  };
  // A plain xargs peel is the command's own tail plus a stand-in for the words xargs appends from stdin
  const appendedInfo = (argv: string[]) => {
    if (argv[argv.length - 1] !== XARGS_OPERAND) return undefined;
    const cmd = argv.slice(0, -1);
    const info = sliceInfo(cmd, outer.length - cmd.length);
    return info && [...info, guessedInfo(XARGS_OPERAND)];
  };
  // find's `{}` is a path, and BSD find -f takes one that starts with `-`; `{} +` is as many paths as find batches
  const execInfo = (argv: string[], at: number) => {
    const batched = outer[at + argv.length] === '+';
    return (sliceInfo(argv, at) ?? argv.map(guessedInfo))
      .map((i, k): WordInfo => (argv[k] === '{}' ? { ...i, lead: true, splat: i.splat || batched } : i));
  };
  // An exec list skips the shell; inline-code asks for this only when no word read as code or an option was rewritten
  const literalInfo = (argv: string[]) => argv.map(() => NO_EXPANSION);
  const check = (d: number, r: Reading, argv: string[], info?: readonly WordInfo[]) => {
    if (!argv.length) return undefined;
    return reason(escalate(baseVerdict(argv.join(' '), argv, 'nested', info), argv, d, false, r, info));
  };
  return {
    command: (script) => reason(classifyBashCommand(script, depth + 1, read.loose)),
    argv: (argv, at) => check(depth + 1, { loose: read.loose, code: true, decodes: read.decodes }, argv,
      at === 'literal' ? literalInfo(argv) : at === undefined ? undefined : execInfo(argv, at)),
    // A wrapper or assignment peel leaves a tail of the same words, whose quoting is still known; anything else is guessed
    peeled: (argv, replacedTail) =>
      check(depth, read, argv, replacedTail ? replacedInfo(argv) : sliceInfo(argv, outer.length - argv.length) ?? appendedInfo(argv)),
    word: (k) => outerInfo?.[k] ?? guessedInfo(outer[k] ?? ''),
    code: read.code,
    decodes: read.decodes,
  };
}

// A worktree script a runner names, judged by the rules inline code gets, one nesting level down
export function scanScript(text: string, lang: CodeLang): string | undefined {
  return scanCode(text, lang, writeCheckAt(1, { loose: false, code: true }, []));
}

// Where `text` came from: the clause as written, its exact words rejoined (quotes gone), or words peeled from a wrapper
type Source = 'raw' | 'dequoted' | 'nested';

// `argv` is the words the program receives, for tables that mustn't read a quoted value as an option
function baseVerdict(text: string, argv: string[], source: Source, info?: readonly WordInfo[]): ToolVerdict {
  const toks = text.trim().split(/\s+/);
  const binary = binaryOf(text);

  // Shell builtins and artifacts are not commands this table can classify at all — a later
  // ship routes an action that leans on one of these to "fix the action", and that only
  // works if they read as `unknown` rather than an innocuous `read`.
  if (BUILTINS_UNKNOWN.has(binary)) {
    return { effect: 'unknown', reason: `${binary} is a shell builtin/artifact` };
  }
  if (INTERPRETERS.has(binary)) {
    return { effect: 'interpreter', reason: `${binary} executes arbitrary code` };
  }
  if (LOCAL_WRITE_BINARIES.has(binary)) {
    return { effect: 'local-write', reason: `${binary} mutates the local filesystem` };
  }

  switch (binary) {
    case 'git': return classifyGit(toks);
    case 'gh': return classifyGh(toks, text, argv, info);
    // The rejoined dequoted text reads `build-x" -w` as `-x -w`, so that reading takes curl's method from the words alone
    case 'curl': return classifyCurl(text, argv, source !== 'dequoted');
    // wget's -X is --exclude-directories
    case 'wget': return classifyCurl(text, undefined, true);
    case 'ssh':
    case 'scp':
    case 'rsync':
      return {
        effect: 'external-write',
        reason: `${binary} reaches a remote host with no reliable read/write distinction`,
      };
    case 'npm':
    case 'yarn':
    case 'pnpm': return classifyNodePkg(toks, binary);
    case 'docker': return classifyDocker(toks);
    case 'kubectl': return classifyKubectl(toks);
    case 'helm': return classifyHelm(toks);
    case 'terraform': return classifyTerraform(toks);
    default: break;
  }

  if (binary === 'find' && toks.some((t) => FIND_EXEC.has(t))) {
    return { effect: 'unknown', reason: 'find -exec runs another program' };
  }
  if (READ_BINARIES.has(binary)) {
    return { effect: 'read', reason: `${binary} only reads` };
  }
  return { effect: 'unknown', reason: `${binary} is not in any known table` };
}

const EFFECT_SEVERITY: Record<ToolEffect, number> = {
  read: 0,
  unknown: 1,
  'local-write': 2,
  interpreter: 3,
  'external-write': 4,
};

export function classifyBashCommand(command: string, depth = 0, loose = false): ToolVerdict {
  const clauses = splitShellClauses(command);
  if (!clauses && depth > 0 && !loose) return { effect: 'external-write', reason: "nested script the parser can't split" };
  if (!clauses || clauses.length === 0) {
    return { effect: 'unknown', reason: 'command could not be split into clauses' };
  }

  let worst = classifyClause(clauses[0]!.text, depth, loose);
  for (const clause of clauses.slice(1)) {
    const verdict = classifyClause(clause.text, depth, loose);
    if (EFFECT_SEVERITY[verdict.effect] > EFFECT_SEVERITY[worst.effect]) worst = verdict;
  }
  return worst;
}
