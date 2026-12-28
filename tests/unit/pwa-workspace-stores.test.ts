// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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

describe('daemon prefs store', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  async function setup(fetchMock: (url: string, init?: RequestInit) => Promise<Response>) {
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn(fetchMock));
    // @ts-expect-error PWA modules are plain JS.
    const { backends, servingId, getBackend } = await import('../../src/pwa/state/backends.js');
    // @ts-expect-error PWA modules are plain JS.
    const { workspace } = await import('../../src/pwa/state/workspace.js');
    // @ts-expect-error PWA modules are plain JS.
    const { daemonPrefs } = await import('../../src/pwa/state/daemon-prefs.js');
    backends.add({ origin: PEER });
    const serving = servingId();
    return { workspace, daemonPrefs, serving, servingOrigin: getBackend(serving).origin as string };
  }

  it('lands a save that settles after a workspace switch only in the backend it was made on', async () => {
    let releasePatch: (() => void) | null = null;
    const { workspace, daemonPrefs, serving, servingOrigin } = await setup(async (url, init) => {
      if (init?.method === 'PATCH') {
        await new Promise<void>((r) => { releasePatch = r; });
        return json({});
      }
      return json({ launchConcurrency: url.startsWith(PEER) ? 7 : 3 });
    });
    await daemonPrefs.forBackend(serving).load();
    await daemonPrefs.forBackend(PEER).load();

    const saved = daemonPrefs.set('launchConcurrency', 4);
    workspace.switchTo(PEER);
    await vi.waitFor(() => expect(releasePatch).not.toBeNull());
    releasePatch!();
    expect(await saved).toBe(true);

    expect(daemonPrefs.get().launchConcurrency).toBe(7);
    expect(daemonPrefs.forBackend(serving).get().launchConcurrency).toBe(4);
    const patchUrls = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url]) => url);
    expect(patchUrls).toEqual([`${servingOrigin}/api/preferences`]);
  });

  it('refuses a save before its daemon has answered, without a request', async () => {
    const { daemonPrefs } = await setup(async () => json({}));
    expect(await daemonPrefs.set('shellCommands', true)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps a local save over a GET that was already in flight', async () => {
    let gets = 0;
    let releaseGet = () => {};
    const { daemonPrefs } = await setup(async (_url, init) => {
      if (init?.method === 'PATCH') return json({});
      gets++;
      if (gets === 2) await new Promise<void>((r) => { releaseGet = r; });
      return json({ launchConcurrency: 3 });
    });
    await daemonPrefs.load();
    const late = daemonPrefs.load();
    expect(await daemonPrefs.set('launchConcurrency', 9)).toBe(true);
    releaseGet();
    await late;
    expect(daemonPrefs.get().launchConcurrency).toBe(9);
  });
});

describe('pre-approval drafts', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('keeps an unsaved edit on the backend it was made on', async () => {
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    // @ts-expect-error PWA modules are plain JS.
    const { backends, servingId } = await import('../../src/pwa/state/backends.js');
    // @ts-expect-error PWA modules are plain JS.
    const { workspace } = await import('../../src/pwa/state/workspace.js');
    // @ts-expect-error PWA modules are plain JS.
    const { daemonPrefs } = await import('../../src/pwa/state/daemon-prefs.js');
    // @ts-expect-error PWA modules are plain JS.
    const { renderPreapprovalsControl, wirePreapprovalsControl, clearPreapprovalsScope } = await import('../../src/pwa/components/work/preapprovals-control.js');
    backends.add({ origin: PEER });
    const serving = servingId();
    await daemonPrefs.forBackend(serving).load();
    await daemonPrefs.forBackend(PEER).load();
    const pushBox = () => {
      // Attached, because a detached checkbox fires no change event on click.
      const el = document.body.appendChild(document.createElement('div'));
      el.innerHTML = renderPreapprovalsControl(undefined, { name: 's1' });
      wirePreapprovalsControl(el, 'plan:j');
      return el.querySelector('[data-pre="push"]') as HTMLInputElement;
    };

    pushBox().click();
    workspace.switchTo(PEER);
    expect(pushBox().checked).toBe(false);

    pushBox().click();
    clearPreapprovalsScope('plan:j', serving);
    expect(pushBox().checked).toBe(true);
    workspace.switchTo(serving);
    expect(pushBox().checked).toBe(false);
  });
});
