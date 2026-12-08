import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import allowlistDefault from '../../../config/allowlist.default.json' with { type: 'json' };
import { ActionRegistry, actionDirFor } from '../../actions/registry.js';
import type { PermissionGroupMap } from '../../actions/types.js';
import { Allowlist, gatedMatch, type AllowlistConfig } from '../../permissions/allowlist.js';
import { denyResp, type HookInput, type HookResponse } from '../../runtime/claude/hooks.js';
import { reachesNetwork } from '../replay-hook.js';
import { EVAL_PLUGIN } from '../replay-runner.js';
import type { BenchCase } from './types.js';

export const REVIEW_ACTION = 'code.review-diff';

const exec = promisify(execFile);

// A git worktree would share the clone's refs, and `git log --all` would show the commit that fixed the bug.
export async function buildCaseRepo(c: BenchCase, dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  // LFS objects aren't fetched from the clone, and a review needs the pointers at most.
  const git = (...args: string[]) => exec('git', ['-C', dir, ...args], { env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' } });
  await git('init', '-q');
  await git('fetch', '-q', '--no-tags', c.repoPath, `${c.headSha}:refs/heads/h`, `${c.baseSha}:refs/heads/b`);
  await git('checkout', '-q', '--detach', 'h');
  await git('update-ref', '-d', 'refs/heads/h');
  await git('update-ref', '-d', 'refs/heads/b');
  // It names the original clone, which holds the fix.
  rmSync(join(dir, '.git', 'FETCH_HEAD'), { force: true });
}

export interface Candidate { actionsRoot: string; pluginDir: string; skillSha: string }

// A copy of the live actions tree with the candidate swapped in, so permissions resolve from its own frontmatter.
export function buildCandidate(skillPath: string, scratch: string, actionsSource = join(homedir(), '.outpost', 'actions')): Candidate {
  const skillMd = readFileSync(skillPath, 'utf8');
  const actionsRoot = join(scratch, 'actions');
  cpSync(actionsSource, actionsRoot, { recursive: true });
  const actionDir = actionDirFor(actionsRoot, REVIEW_ACTION).dir;
  writeFileSync(join(actionDir, 'SKILL.md'), skillMd);
  const candAllowlist = join(dirname(skillPath), 'allowlist.json');
  if (existsSync(candAllowlist)) cpSync(candAllowlist, join(actionDir, 'allowlist.json'));

  const pluginDir = join(scratch, 'plugin');
  mkdirSync(join(pluginDir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: EVAL_PLUGIN, version: '0.0.0' }));
  cpSync(actionDir, join(pluginDir, 'skills', REVIEW_ACTION), { recursive: true });
  return { actionsRoot, pluginDir, skillSha: createHash('sha256').update(skillMd).digest('hex') };
}

export interface GateOpts {
  actionsRoot: string;
  permissionGroups: PermissionGroupMap;
  worktree: string;
  cwd: string;
  sessionId: string;
  forbiddenRoots: string[];
  // Exceptions inside a forbidden root, e.g. the shared action files the skill reads.
  allowedUnder: string[];
}

const PATH_FIELDS = ['file_path', 'path', 'notebook_path'];
const RESOURCE_TOOLS = new Set(['ListMcpResourcesTool', 'ReadMcpResourceTool']);

function within(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

function expandHome(p: string): string {
  return p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());
}

// A glob is judged by the directory its first wildcard sits in: `~/.outpos?/jobs` searches all of `~`.
function pathOf(token: string, cwd: string): string {
  const expanded = expandHome(token);
  const wild = expanded.search(/[*?[{]/);
  const literal = wild < 0 ? expanded : dirname(expanded.slice(0, wild + 1));
  return resolve(cwd, literal);
}

function pathTokens(command: string): string[] {
  return command.split(/[\s;|&<>()'"`=,]+/).filter((t) => /^(\/|~|\$HOME|\$\{HOME\}|\.)/.test(t) || t.includes('/'));
}

function reachesForbidden(p: string, opts: GateOpts): boolean {
  if (opts.allowedUnder.some((a) => within(a, p))) return false;
  // An ancestor of a root reaches it too: `grep -r x ~` reads ~/.outpost/jobs.
  return opts.forbiddenRoots.some((root) => within(root, p) || within(p, root));
}

// PreToolUse for a bench run: the reviewer's own allowlist, minus every route to the answer.
export function makeGate(opts: GateOpts): (h: HookInput) => HookResponse {
  const registry = new ActionRegistry(opts.actionsRoot, { permissionGroups: opts.permissionGroups });
  try { registry.load(); } catch { /* other actions' invalid entries don't matter here */ }
  if (!registry.getAction(REVIEW_ACTION)) throw new Error(`${REVIEW_ACTION} failed to load from ${opts.actionsRoot}`);
  const allowlist = new Allowlist(allowlistDefault as AllowlistConfig, { actionRegistry: registry });
  const gated = registry.gatedFor(REVIEW_ACTION);
  const allow: HookResponse = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };

  return ({ tool_name: tool, tool_input: input }) => {
    if (tool.startsWith('mcp__outpost__')) return allow;
    if (tool.startsWith('mcp__') || RESOURCE_TOOLS.has(tool)) return denyResp('No MCP servers in the bench.');
    if (tool === 'WebFetch' || tool === 'WebSearch') return denyResp('No network in the bench.');
    const fields = (input ?? {}) as Record<string, unknown>;
    const command = tool === 'Bash' ? String(fields.command ?? '') : '';
    if (command && reachesNetwork(command)) return denyResp('No network in the bench.');
    const paths = [
      ...pathTokens(command).map((t) => pathOf(t, opts.cwd)),
      ...PATH_FIELDS.flatMap((f) => (typeof fields[f] === 'string' ? [pathOf(fields[f], opts.cwd)] : [])),
    ];
    if (paths.some((p) => reachesForbidden(p, opts))) return denyResp('Outside the bench.');
    if (gated && gatedMatch(gated, tool, input)) return denyResp('Writes are not available in the bench.');
    if (allowlist.allows(tool, input, undefined, REVIEW_ACTION, opts.worktree, opts.sessionId)) return allow;
    return denyResp(`Not in ${REVIEW_ACTION} allowlist.`);
  };
}
