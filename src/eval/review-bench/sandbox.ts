import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  const git = (...args: string[]) => exec('git', ['-C', dir, ...args]);
  await git('init', '-q');
  await git('fetch', '-q', '--no-tags', c.repoPath, `${c.headSha}:refs/heads/h`, `${c.baseSha}:refs/heads/b`);
  await git('checkout', '-q', '--detach', 'h');
  await git('update-ref', '-d', 'refs/heads/h');
  await git('update-ref', '-d', 'refs/heads/b');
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
  sessionId: string;
  forbiddenRoots: string[];
}

const PATH_FIELDS = ['file_path', 'path', 'notebook_path'];

function under(root: string, p: string): boolean {
  const rel = relative(root, resolve(p.replace(/^~(?=\/|$)/, homedir())));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

function namesRoot(command: string, root: string): boolean {
  const home = homedir();
  const spellings = [root];
  if (root.startsWith(`${home}/`)) {
    const rel = root.slice(home.length + 1);
    spellings.push(`~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`);
  }
  return spellings.some((s) => command.includes(s));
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
    if (tool === 'WebFetch' || tool === 'WebSearch') return denyResp('No network in the bench.');
    const fields = (input ?? {}) as Record<string, unknown>;
    const command = tool === 'Bash' ? String(fields.command ?? '') : '';
    if (command && reachesNetwork(command)) return denyResp('No network in the bench.');
    for (const root of opts.forbiddenRoots) {
      if (command && namesRoot(command, root)) return denyResp('Outside the bench.');
      for (const f of PATH_FIELDS) {
        if (typeof fields[f] === 'string' && under(root, fields[f])) return denyResp('Outside the bench.');
      }
    }
    if (gated && gatedMatch(gated, tool, input)) return denyResp('Writes are not available in the bench.');
    if (allowlist.allows(tool, input, undefined, REVIEW_ACTION, opts.worktree, opts.sessionId)) return allow;
    return denyResp(`Not in ${REVIEW_ACTION} allowlist.`);
  };
}
