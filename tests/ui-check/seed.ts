import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StartDaemonOpts } from '../e2e/harness/daemon.js';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'e2e', 'fixtures');

export type SeedVariant = 'default' | 'empty' | 'long-text';

// Long enough to wrap twice at 1440, with one unbroken token that can only ellipsize or overflow.
const LONG_TITLE = 'Stop the mergeable flag flapping between UNKNOWN and MERGEABLE while CI reruns after a force-push, and keep the cockpit row from reordering every time the watcher polls the pull request again';
const LONG_TOKEN = `src/pwa/components/${'a'.repeat(60)}.js`;

// Enough content that list rows, a session and a gated step render instead of only empty
// states — modelled on cockpit-board.spec.ts's seed.
export function seedOpts(variant: SeedVariant = 'default'): { opts: StartDaemonOpts; cleanup: () => void } {
  // The daemon links its actions into $HOME/.claude/skills at boot; with the real HOME
  // that repoints the user's live skills at this throwaway runtime dir.
  const home = mkdtempSync(join(tmpdir(), 'outpost-ui-check-home-'));
  if (variant === 'empty') {
    return {
      opts: { fixturePath: join(FIXTURES, 'simple-text-response.jsonl'), localhostOnly: true, extraEnv: { HOME: home } },
      cleanup: () => rmSync(home, { recursive: true, force: true }),
    };
  }

  const repo = mkdtempSync(join(tmpdir(), 'outpost-ui-check-'));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'init']);

  // The fixture's own dates are older than the 7-day auto-archive window.
  const long = variant === 'long-text';
  let jsonl = readFileSync(join(FIXTURES, 'seeded-session.jsonl'), 'utf8')
    .replaceAll('2026-06-10T', `${new Date().toISOString().slice(0, 10)}T`);
  if (long) {
    jsonl = jsonl
      .replace('"summary":"Investigate flaky test"', `"summary":"${LONG_TITLE}"`)
      .replace('"content":"check the flaky test"', `"content":"${LONG_TITLE} in ${LONG_TOKEN}"`);
  }
  jsonl += seedFileRows(repo, long);
  const draft = long ? `## ${LONG_TITLE}\n\nUNKNOWN flaps in ${LONG_TOKEN}.\n` : '## Problem\n\nUNKNOWN flaps.\n';
  const now = Date.now();
  const job = {
    id: 'uic-job-1', source: 'manual', title: long ? LONG_TITLE : 'Stop mergeable flapping', description: long ? LONG_TITLE : '', state: 'executing',
    steps: [{
      id: 'uic-step-1', type: 'orchestrated', controller: 'code.orchestrate-pr', title: long ? `Fix the watcher in ${LONG_TOKEN}` : 'Fix the watcher', description: long ? LONG_TITLE : '',
      workspace: { kind: 'writable', repoCwd: repo, branch: 'outpost/uic-step-1' }, goal: 'g', inputs: {},
      phase: 'spec', state: 'gate_pending_approval',
      gate: { draft, question: 'Approve the spec?', requestedAt: now },
      artifacts: { spec: draft },
      sessionId: '66666666-6666-6666-6666-666666666666', dispatches: [], inbox: [], roundsSpent: 1, consecutiveSelfRounds: 0,
      createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };

  return {
    opts: {
      fixturePath: join(FIXTURES, 'simple-text-response.jsonl'),
      initialProjects: [{ cwd: repo, sessions: [{ id: '77777777-7777-7777-7777-777777777777', jsonl }] }],
      initialJobs: [job],
      localhostOnly: true,
      extraEnv: { HOME: home },
    },
    cleanup: () => {
      rmSync(repo, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const PLAN_MD = `# Watcher plan

The PR watcher wakes a controller only on a signal some ladder row can act on.

## Steps

- Read the mergeable flag after CI settles, not on every poll.
- Hold a flip to UNKNOWN for one poll before reporting it.
- Keep the cockpit row in place while the flag is unknown.

\`\`\`ts
if (prev === 'MERGEABLE' && next === 'UNKNOWN') return prev;
\`\`\`
`;

// Completed file tool rows: a markdown Write, a Read from line 40, and a Read of a file that no longer exists.
function seedFileRows(repo: string, long: boolean): string {
  const plan = join(repo, 'docs', long ? `${'a'.repeat(60)}-plan.md` : 'plan.md');
  const watcher = join(repo, 'src', 'watcher.js');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(plan, PLAN_MD);
  writeFileSync(watcher, Array.from({ length: 80 }, (_, i) => `const step${i + 1} = poll(${i + 1});`).join('\n') + '\n');
  const at = `${new Date().toISOString().slice(0, 10)}T10:00:0`;
  const usage = { input_tokens: 5, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const call = (n: number, id: string, name: string, input: object) => ({
    type: 'assistant', timestamp: `${at}${n}Z`,
    message: { id: `msg_seed_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }], model: 'claude-opus-4-7', usage },
  });
  const result = (n: number, id: string) => ({
    type: 'user', timestamp: `${at}${n}Z`,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  });
  return [
    call(2, 'toolu_seed_w', 'Write', { file_path: plan, content: PLAN_MD }),
    result(3, 'toolu_seed_w'),
    call(4, 'toolu_seed_r', 'Read', { file_path: watcher, offset: 40, limit: 20 }),
    result(5, 'toolu_seed_r'),
    call(6, 'toolu_seed_gone', 'Read', { file_path: join(repo, 'notes', 'deleted.md') }),
    result(7, 'toolu_seed_gone'),
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
}
