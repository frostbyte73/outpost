import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerActionsRoutes, type ActionsRoutesDeps } from '../../src/routes/actions.js';
import type { Server } from '../../src/server.js';
import { ActionEditsStore } from '../../src/storage/action-edits-store.js';

// A proposal with no edit to land on used to be logged and dropped, and the caller still got
// {ok:true} — so scheduled improver runs that never learned their session id read as delivered.

let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'outpost-proposal-refused-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function handlers() {
  const deps = {
    outpostActionsDir: join(root, 'actions'),
    RUNTIME_DIR: root,
    SRC_DIR: root,
    secret: 's',
    config: { httpPort: null },
    actionEditsStore: new ActionEditsStore(),
  } as unknown as ActionsRoutesDeps;
  return registerActionsRoutes({ route() {} } as unknown as Server, deps);
}

describe('onActionProposalHandler', () => {
  it('refuses a proposal whose sessionId has no edit-session', async () => {
    await expect(handlers().onActionProposalHandler(JSON.stringify({
      sessionId: 'unknown', actionName: 'read.investigate', summary: 's', skillMd: 'x',
    }))).rejects.toThrow(/proposal refused: no edit-session for unknown/);
  });

  it('refuses a proposal with no sessionId', async () => {
    await expect(handlers().onActionProposalHandler(JSON.stringify({
      actionName: 'read.investigate', summary: 's', skillMd: 'x',
    }))).rejects.toThrow(/proposal refused: missing sessionId/);
  });
});
