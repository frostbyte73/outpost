import { describe, it, expect, afterEach } from 'vitest';
import { request as httpRequest } from 'node:http';
import { Server } from '../../src/server.js';
import { registerSessionsRoutes } from '../../src/routes/sessions.js';
import { InteractiveStore } from '../../src/session/interactive-store.js';
import { freePort } from '../e2e/harness/port.js';

function post(port: number, path: string, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

let server: Server | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

async function start(refusal: string | undefined) {
  const interactive = new InteractiveStore();
  const port = await freePort();
  server = new Server({ httpPort: port, heartbeatMs: 0 });
  registerSessionsRoutes(server, {
    manager: { runtimeSwitchPending: () => false, interrupt() {}, sendTurn() {}, runtimeOf: () => 'claude' },
    interactive,
    interactiveTarget: () => ({ jobId: 'j', stepId: 's' }),
    jobIdForSession: () => 'j',
    tickJob() {}, markJobEngaged() {},
    wheelRefusal: () => refusal,
    info: {},
  } as never);
  await server.listen();
  return { port, interactive };
}

describe('taking the wheel', () => {
  it('is refused on a conversational step', async () => {
    const { port, interactive } = await start('reply in it instead');
    const res = await post(port, '/api/sessions/sess-1/interactive', { on: true });
    expect(res).toEqual({ status: 409, body: 'reply in it instead' });
    expect(interactive.isInteractive('sess-1')).toBe(false);
  });

  it('is allowed elsewhere', async () => {
    const { port, interactive } = await start(undefined);
    expect((await post(port, '/api/sessions/sess-1/interactive', { on: true })).status).toBe(200);
    expect(interactive.isInteractive('sess-1')).toBe(true);
  });
});
