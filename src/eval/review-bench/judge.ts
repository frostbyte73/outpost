import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runClaudeOnce, type RunClaudeOnce } from '../../runtime/claude/once.js';
import { evalChildEnv } from '../replay-runner.js';
import type { BenchBug, CatchVerdict, ReviewIssue } from './types.js';

export type JudgeCatch = (bug: BenchBug, issues: ReviewIssue[]) => Promise<CatchVerdict & { costUsd: number }>;

const TIMEOUT_MS = 5 * 60 * 1000;

const SYSTEM_PROMPT = 'You decide whether a code review found a specific known bug. You get the bug (title, file, lines, description) and the review\'s numbered findings. The bug is caught when some finding identifies the same defect: the same faulty behavior with the same root cause, even if it cites a different line or proposes a different fix. A finding on the right file about a different problem is not a catch. Return the index of the matching finding, or null.';

const SCHEMA = {
  type: 'object',
  required: ['caught', 'matchedIssueIndex', 'reason'],
  additionalProperties: false,
  properties: {
    caught: { type: 'boolean' },
    matchedIssueIndex: { type: ['integer', 'null'] },
    reason: { type: 'string' },
  },
};

let emptyCwd: string | undefined;

export function claudeJudgeCatch(run: RunClaudeOnce = runClaudeOnce): JudgeCatch {
  return async (bug, issues) => {
    emptyCwd ??= mkdtempSync(join(tmpdir(), 'review-bench-judge-'));
    const lines = bug.startLine ? `:${bug.startLine}${bug.endLine && bug.endLine !== bug.startLine ? `-${bug.endLine}` : ''}` : '';
    const findings = issues.length
      ? issues.map((i, n) => `[${n}] (${i.severity}) ${i.file ?? '?'}${i.line ? `:${i.line}` : ''} — ${i.comment}`).join('\n')
      : '(no findings)';
    const prompt = `# Known bug\n${bug.title}\n${bug.file}${lines}\n\n${bug.body}\n\n# Review findings\n${findings}`;
    const res = await run(prompt, {
      cwd: emptyCwd,
      env: evalChildEnv(process.env, {}),
      model: 'opus',
      tools: [],
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      persistSession: false,
      extraArgs: { 'disable-slash-commands': null },
      systemPrompt: SYSTEM_PROMPT,
      outputFormat: { type: 'json_schema', schema: SCHEMA },
    }, { timeoutMs: TIMEOUT_MS });
    const out = (res?.subtype === 'success' ? res.structured_output : undefined) as Partial<CatchVerdict> | undefined;
    if (typeof out?.caught !== 'boolean') throw new Error(`judge gave no usable verdict: ${JSON.stringify(res ?? null).slice(0, 200)}`);
    const idx = out.caught && Number.isInteger(out.matchedIssueIndex) && out.matchedIssueIndex! >= 0 && out.matchedIssueIndex! < issues.length
      ? out.matchedIssueIndex!
      : null;
    return { caught: out.caught, matchedIssueIndex: idx, reason: String(out.reason ?? ''), costUsd: res?.total_cost_usd ?? 0 };
  };
}
