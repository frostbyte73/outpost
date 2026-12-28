// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';

const PEER = 'https://peer.tail.ts.net';

beforeEach(() => {
  localStorage.clear();
});

describe('per-backend work and approval stores', () => {
  it('applies each backend broadcast to its own workspace, including while it is in the background', async () => {
    vi.resetModules();
    // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
    const { backends, servingId } = await import('../../src/pwa/state/backends.js');
    // @ts-expect-error PWA modules are plain JS.
    const { workspace } = await import('../../src/pwa/state/workspace.js');
    // @ts-expect-error PWA modules are plain JS.
    const { work } = await import('../../src/pwa/state/work.js');
    // @ts-expect-error PWA modules are plain JS.
    const { approvals } = await import('../../src/pwa/state/approvals.js');
    // @ts-expect-error PWA modules are plain JS.
    const { dispatchBroadcast, installDispatchDeps } = await import('../../src/pwa/ws/dispatch.js');
    installDispatchDeps({
      state: {},
      renderSession() {},
      renderList() {},
      ensureAskInlineTile() {},
      sendApprovalDecide() {},
      showApprovalToast() {},
      loadSessions() {},
    });
    backends.add({ origin: PEER });
    const serving = servingId();

    const job = (id: string) => ({ type: 'work_job_changed', jobId: id, job: { id, updatedAt: 1 } });
    const snapshot = (approvalId: string) => ({
      type: 'notifications_snapshot',
      approvals: [{ approvalId, sessionId: `s-${approvalId}`, tool: 'Bash' }],
    });
    dispatchBroadcast(job('a1'), serving);
    dispatchBroadcast(job('b1'), PEER);
    dispatchBroadcast(snapshot('ap-a'), serving);
    dispatchBroadcast(snapshot('ap-b'), PEER);

    const jobIds = () => work.get().jobs.map((j: any) => j.id);
    const approvalIds = () => approvals.get().pending.map((a: any) => a.approvalId);
    expect(jobIds()).toEqual(['a1']);
    expect(approvalIds()).toEqual(['ap-a']);

    workspace.switchTo(PEER);
    expect(jobIds()).toEqual(['b1']);
    expect(approvalIds()).toEqual(['ap-b']);
  });
});
