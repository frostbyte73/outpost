import { describe, it, expect } from 'vitest';
import { createRuntimeHost } from '../../src/runtime/daemon-host.js';

// A conversational turn ending is Claude handing the conversation back: one "needs you" push,
// never the generic "Claude finished" one too, and no unresolved-step failure armed.
function host(opts: { conversational: boolean; draftVersion?: number; shouldNotify?: boolean }) {
  const pushes: Array<Record<string, unknown>> = [];
  const armed: string[] = [];
  const engine = {
    clearStall() {},
    consumeStaleTurnStop: () => false,
    onConversationalTurnEnded: () => opts.conversational,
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

  it('leaves other sessions on the generic path', () => {
    const { pushes, armed } = host({ conversational: false, shouldNotify: true });
    expect(armed).toEqual(['sess-1']);
    expect(pushes[0]).toMatchObject({ title: 'Claude finished: session title' });
  });
});
