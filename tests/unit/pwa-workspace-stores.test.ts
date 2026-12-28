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

  it('routes run and schedule broadcasts to the delivering backend', async () => {
    vi.resetModules();
    // @ts-expect-error PWA modules are plain JS.
    const { backends, servingId } = await import('../../src/pwa/state/backends.js');
    // @ts-expect-error PWA modules are plain JS.
    const { workspace } = await import('../../src/pwa/state/workspace.js');
    // @ts-expect-error PWA modules are plain JS.
    const { runs } = await import('../../src/pwa/state/runs.js');
    // @ts-expect-error PWA modules are plain JS.
    const { schedulesStore } = await import('../../src/pwa/state/schedules.js');
    // @ts-expect-error PWA modules are plain JS.
    const { dispatchBroadcast } = await import('../../src/pwa/ws/dispatch.js');
    backends.add({ origin: PEER });
    const serving = servingId();

    dispatchBroadcast({ type: 'run_appended', run: { id: 'r-a' } }, serving);
    dispatchBroadcast({ type: 'run_appended', run: { id: 'r-b' } }, PEER);
    dispatchBroadcast({ type: 'schedule_draft_ready', sessionId: 'd-a', name: 'a' }, serving);
    dispatchBroadcast({ type: 'schedule_draft_ready', sessionId: 'd-b', name: 'b' }, PEER);
    await vi.dynamicImportSettled();

    const runIds = () => runs.get().runs.map((r: any) => r.id);
    const draftIds = () => [...schedulesStore.get().draftBySession.keys()];
    expect(runIds()).toEqual(['r-a']);
    expect(draftIds()).toEqual(['d-a']);

    workspace.switchTo(PEER);
    expect(runIds()).toEqual(['r-b']);
    expect(draftIds()).toEqual(['d-b']);
  });
});

describe('update store ensureFresh', () => {
  it('refetches after a failed status load, but not once a later call succeeded, so an action error stays shown', async () => {
    vi.resetModules();
    // @ts-expect-error PWA modules are plain JS.
    const { updateStore } = await import('../../src/pwa/state/update.js');
    const fetchMock = vi.fn(async (_url: string) => new Response('daemon asleep', { status: 503 }));
    const statusGets = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/api/update')).length;
    vi.stubGlobal('fetch', fetchMock);

    await updateStore.ensureLoaded();
    await updateStore.ensureFresh();
    expect(statusGets()).toBe(2);

    fetchMock.mockImplementation(async (url) => (url.endsWith('/apply')
      ? new Response('apply failed', { status: 500 })
      : new Response(JSON.stringify({ behind: 1 }), { status: 200 })));
    await updateStore.check();
    await updateStore.apply();
    await updateStore.ensureFresh();
    expect(statusGets()).toBe(2);
    expect(updateStore.get().error).toBe('apply failed');
    vi.unstubAllGlobals();
  });
});
