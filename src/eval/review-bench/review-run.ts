import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { PermissionGroupMap } from '../../actions/types.js';
import { gateMatcher } from '../../runtime/claude/hooks.js';
import { runClaudeOnce, type RunClaudeOnce } from '../../runtime/claude/once.js';
import { EVAL_PLUGIN, evalChildEnv } from '../replay-runner.js';
import type { JudgeCatch } from './judge.js';
import { buildCaseRepo, makeGate, REVIEW_ACTION, type Candidate } from './sandbox.js';
import type { BenchCase, CaseAttempt, ReviewIssue } from './types.js';

const SEVERITIES = new Set(['error', 'warn', 'info']);
const CAPTURED = 'Captured for evaluation — stop your turn now.';

export function parseReviewOutput(raw: string): { summary: string; issues: ReviewIssue[] } {
  const bad = new Error('review output is not the review JSON');
  let parsed: { summary?: unknown; issues?: unknown };
  try { parsed = JSON.parse(raw); } catch { throw bad; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.issues)) throw bad;
  const issues = parsed.issues.map((i: Record<string, unknown>) => {
    if (!i || !SEVERITIES.has(i.severity as string) || typeof i.comment !== 'string') throw bad;
    return {
      severity: i.severity as ReviewIssue['severity'],
      ...(typeof i.file === 'string' ? { file: i.file } : {}),
      ...(typeof i.line === 'number' ? { line: i.line } : {}),
      comment: i.comment,
    };
  });
  return { summary: typeof parsed.summary === 'string' ? parsed.summary : '', issues };
}

export interface AttemptOpts {
  candidate: Candidate;
  permissionGroups: PermissionGroupMap;
  forbiddenRoots: string[];
  allowedUnder: string[];
  scratchRoot: string;
  model: string;
  budgetUsd: number;
  timeoutMs: number;
  judge: JudgeCatch;
  run?: RunClaudeOnce;
}

type Capture = { output?: string; failed?: string };

function captureServer(cap: Capture) {
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  const ids = { jobId: z.string().optional(), stepId: z.string().optional() };
  return createSdkMcpServer({
    name: 'outpost',
    tools: [
      tool('submit_step_output', 'Submit the step output (JSON-stringified review).', { ...ids, output: z.string() },
        async (a) => { cap.output = a.output; return text(CAPTURED); }),
      tool('submit_step_failed', 'Fail the step with a reason.', { ...ids, reason: z.string() },
        async (a) => { cap.failed = a.reason; return text(CAPTURED); }),
      tool('submit_journal', 'Record a lesson.', { ...ids, action: z.string().optional(), outcome: z.string().optional(), lesson: z.string().optional() },
        async () => text('ok')),
    ],
  });
}

// One reviewer run over one case, judged; never throws — a failure is an `error` attempt.
export async function runCaseAttempt(c: BenchCase, attempt: number, opts: AttemptOpts): Promise<CaseAttempt> {
  const started = Date.now();
  const scratch = join(opts.scratchRoot, `${c.id}-${attempt}`);
  const base = { caseId: c.id, attempt, issues: [] as ReviewIssue[] };
  let costUsd = 0;
  const fail = (error: string): CaseAttempt => ({ ...base, status: 'error', error, costUsd, durationMs: Date.now() - started });
  try {
    const repo = join(scratch, 'repo');
    const cwd = join(scratch, 'cwd');
    mkdirSync(cwd, { recursive: true });
    await buildCaseRepo(c, repo);
    const envelopePath = join(scratch, 'envelope.json');
    writeFileSync(envelopePath, JSON.stringify({
      kind: 'step', jobId: 'review-bench', stepId: c.id, workspace: { kind: 'none' },
      inputs: { worktreePath: repo, diffRange: `${c.baseSha}...${c.headSha}`, context: c.context },
    }, null, 2));

    const sessionId = `review-bench-${c.id}-${attempt}`;
    const gate = makeGate({
      actionsRoot: opts.candidate.actionsRoot, permissionGroups: opts.permissionGroups,
      worktree: repo, cwd, sessionId, forbiddenRoots: [...opts.forbiddenRoots, c.repoPath], allowedUnder: opts.allowedUnder,
    });
    const cap: Capture = {};
    const result = await (opts.run ?? runClaudeOnce)(`/${EVAL_PLUGIN}:${REVIEW_ACTION}`, {
      cwd,
      env: evalChildEnv(process.env, {
        OUTPOST_ENVELOPE: envelopePath, JOB_ID: 'review-bench', STEP_ID: c.id, ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      }),
      persistSession: false,
      permissionMode: 'default',
      permissionPrompts: 'none',
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user', 'project', 'local'],
      mcpServers: { outpost: captureServer(cap) },
      strictMcpConfig: true,
      plugins: [{ type: 'local', path: opts.candidate.pluginDir }],
      maxBudgetUsd: opts.budgetUsd,
      model: opts.model,
      hooks: { PreToolUse: [gateMatcher(0, gate)] },
    }, { timeoutMs: opts.timeoutMs });
    costUsd = result && Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : opts.budgetUsd;
    if (cap.failed) return fail(`reviewer failed: ${cap.failed}`);
    if (cap.output === undefined) return fail(result ? `no review submitted (${result.subtype})` : 'claude produced no result');

    const { summary, issues } = parseReviewOutput(cap.output);
    let verdict;
    try {
      verdict = await opts.judge(c.bug, issues);
    } catch (e) {
      return { ...fail(`judge: ${(e as Error).message}`), summary, issues };
    }
    costUsd += verdict.costUsd;
    const { costUsd: _judgeCost, ...v } = verdict;
    return { ...base, status: 'ok', summary, issues, verdict: v, costUsd, durationMs: Date.now() - started };
  } catch (e) {
    return fail((e as Error).message);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Everything Outpost records holds Devin's comments or the later fix; only the shared action files are needed.
export const benchRoots = (runtimeDir: string) => ({
  forbiddenRoots: [runtimeDir, join(homedir(), '.claude', 'projects')],
  allowedUnder: [join(runtimeDir, 'actions')],
});
