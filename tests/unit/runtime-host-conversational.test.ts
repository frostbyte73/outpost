import { describe, it, expect } from 'vitest';
import { createRuntimeHost } from '../../src/runtime/daemon-host.js';

// A conversational turn ending is Claude handing the conversation back: one "needs you" push,
// never the generic "Claude finished" one too, and no unresolved-step failure armed.
function host(opts: { conversational: boolean; draftVersion?: number; shouldNotify?: boolean; selfApproving?: boolean }) {
  const pushes: Array<Record<string, unknown>> = [];
  const armed: string[] = [];
  const engine = {
    clearStall() {},
    consumeStaleTurnStop: () => false,
    // A step approving itself is handled without waiting on the user, so needsYou never fires.
    onConversationalTurnEnded: (_id: string, needsYou?: () => void) => {
      if (opts.conversational && !opts.selfApproving) needsYou?.();
      return opts.conversational;
    },
    conversationalStepFor: () => opts.conversational
      ? { jobId: 'j', step: { title: 'Shape the brief', authorDraft: opts.draftVersion ? { version: opts.draftVersion } : undefined } }
      : undefined,
    armUnresolvedCheck: (id: string) => { armed.push(id); return true; },
    onControllerTurnEnded() {},
  };
  const h = createRuntimeHost({
    engine, manager: {}, endTurn() {},
    stopTracker: { consume: () => ({ shouldNotify: opts.shouldNotify ?? false, turnDurationMs: 5000 }) },
    pushSender: { send: async (p: Record<string, unknown>) => { pushes.push(p); } },
    findSessionTitle: () => 'session title',
  } as never);
  h.onTurnEnded('sess-1');
  return { pushes, armed };
}

describe('onTurnEnded on a conversational step', () => {
  it('pushes the draft version even when the turn was too short to notify', () => {
    const { pushes, armed } = host({ conversational: true, draftVersion: 3 });
    expect(pushes).toEqual([{
      title: 'Shape the brief needs you', body: 'Draft v3 is ready.', tag: 'stop-sess-1', data: { kind: 'stop', sessionId: 'sess-1' },
    }]);
    expect(armed).toEqual([]);
  });

  it('says Claude is waiting when there is no draft yet, and sends only that push', () => {
    const { pushes } = host({ conversational: true, shouldNotify: true });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ body: 'Claude is waiting for your answer.' });
  });

  it('pushes nothing for a step that approves itself at its turn end', () => {
    const { pushes, armed } = host({ conversational: true, draftVersion: 2, shouldNotify: true, selfApproving: true });
    expect(pushes).toEqual([]);
    expect(armed).toEqual([]);
  });

  it('leaves other sessions on the generic path', () => {
    const { pushes, armed } = host({ conversational: false, shouldNotify: true });
    expect(armed).toEqual(['sess-1']);
    expect(pushes[0]).toMatchObject({ title: 'Claude finished: session title' });
  });
});

describe('onTurnFailed on a conversational step', () => {
  function failed(opts: { conversational: boolean; error?: string }) {
    const pushes: Array<Record<string, unknown>> = [];
    const calls: string[] = [];
    const engine = {
      consumeStaleTurnStop: () => false,
      onApiStop: () => { calls.push('stall'); return true; },
      onConversationalTurnEnded: () => { calls.push('waiting'); return opts.conversational; },
      conversationalStepFor: () => opts.conversational ? { jobId: 'j', step: { title: 'Shape the brief' } } : undefined,
    };
    const h = createRuntimeHost({
      engine, manager: {}, endTurn() {},
      stopTracker: { consume: () => ({ shouldNotify: false }) },
      pushSender: { send: async (p: Record<string, unknown>) => { pushes.push(p); } },
      findSessionTitle: () => 'session title',
      noteAuthFailure: () => { pushes.push({ auth: true }); },
    } as never);
    h.onTurnFailed('sess-1', opts.error ?? 'rate_limit');
    return { pushes, calls };
  }

  it('keeps the stall, parks the step and sends only the needs-you push', () => {
    const { pushes, calls } = failed({ conversational: true });
    expect(calls).toEqual(['stall', 'waiting']);
    expect(pushes).toEqual([{
      title: 'Shape the brief needs you',
      body: 'Stopped on an API error: rate limit. Reply or resume to continue.',
      tag: 'stop-sess-1', data: { kind: 'stop', sessionId: 'sess-1' },
    }]);
  });

  it('adds nothing to the auth card', () => {
    const { pushes } = failed({ conversational: true, error: 'authentication_failed' });
    expect(pushes).toEqual([{ auth: true }]);
  });

  it('leaves other sessions on the API-error push', () => {
    const { pushes } = failed({ conversational: false });
    expect(pushes).toEqual([expect.objectContaining({ title: 'Stopped on an API error: rate limit', tag: 'api-error-rate_limit' })]);
  });
});
