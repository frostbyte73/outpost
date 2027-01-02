import { describe, it, expect, vi } from 'vitest';
import { PrWatcher } from '../../src/integrations/pr-watcher.js';

const PR_URL = 'https://github.com/acme/example/pull/16';

function step(id: string, pr?: Record<string, unknown>) {
  return {
    id, type: 'orchestrated', controller: 'code.orchestrate-pr',
    title: id, description: '', goal: id,
    state: 'waiting', cancelled: false, sessionId: `sess-${id}`,
    workspace: { kind: 'writable', repoCwd: '/tmp/repo', branch: `outpost/${id}` },
    ...(pr ? { pr } : {}),
    dispatches: [], inbox: [], roundsSpent: 0, consecutiveSelfRounds: 0,
    createdAt: 0, updatedAt: 0,
  };
}

function watcher(steps: ReturnType<typeof step>[]) {
  const job = { id: 'j1', state: 'executing', steps };
  const queue = { get: () => job, list: () => [job] } as never;
  const engine = { applyPrFacts: vi.fn(), pushStepInbox: vi.fn() };
  const runGh = vi.fn(async (_cwd: string, args: string[]) =>
    args[0] === 'api' && args[1] !== 'user' ? '[]'
      : JSON.stringify({ number: 16, url: PR_URL, state: 'OPEN', login: 'me', reviews: [], comments: [] }));
  const remoteHead = vi.fn(async () => undefined);
  return { w: new PrWatcher({ queue, engine: engine as never, runGh, remoteHead }), runGh, remoteHead };
}

// The hot loop is there for the wait the user watches — CI, review, merge on an open PR. It must
// not quietly turn every pre-PR step's discovery into a 30-second `gh pr list` + `ls-remote`.
describe('PrWatcher hot loop', () => {
  it('re-checks a step whose PR is open', async () => {
    const { w, runGh } = watcher([step('a', { prUrl: PR_URL, prState: 'open' })]);
    await w.syncHot();
    expect(runGh.mock.calls.some(([, a]) => a[0] === 'pr' && a[1] === 'view')).toBe(true);
  });

  it('leaves discovery to the sweep', async () => {
    const { w, runGh, remoteHead } = watcher([step('a', { prUrl: PR_URL, prState: 'open' }), step('b')]);
    await w.syncHot();
    expect(runGh.mock.calls.some(([, a]) => a[0] === 'pr' && a[1] === 'list')).toBe(false);
    expect(remoteHead).not.toHaveBeenCalled();
  });

  it('skips merged and closed PRs', async () => {
    const { w, runGh } = watcher([
      step('a', { prUrl: PR_URL, prState: 'merged' }),
      step('b', { prUrl: PR_URL, prState: 'closed' }),
    ]);
    await w.syncHot();
    expect(runGh).not.toHaveBeenCalled();
  });

  it('skips a tick while the previous one is still in flight', async () => {
    const { w, runGh } = watcher([step('a', { prUrl: PR_URL, prState: 'open' })]);
    await Promise.all([w.syncHot(), w.syncHot()]);
    expect(runGh.mock.calls.filter(([, a]) => a[0] === 'pr' && a[1] === 'view')).toHaveLength(1);
  });
});
