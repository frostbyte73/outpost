import { chmodSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { removeSocket } from './paths.js';
import { MAX_FRAME, type HookRuntime } from './protocol.js';

export interface HookEndpointDeps {
  path: string;
  // Undefined when no live session of that runtime holds the credential
  hook: (runtime: HookRuntime, credential: string, body: string) => Promise<string | undefined>;
  warn: (event: string, fields: Record<string, unknown>) => void;
}

const ROUTES: Record<string, HookRuntime> = { '/hook/codex': 'codex', '/hook/cursor': 'cursor' };

// Codex's and Cursor's hook scripts, on a 0600 socket so a gate waits here across a daemon restart
export async function startHookEndpoint(d: HookEndpointDeps): Promise<Server> {
  const server = createServer((req, res) => {
    req.on('error', () => {});
    const runtime = ROUTES[req.url ?? ''];
    if (!runtime) return end(res, 404, 'not found');
    if (req.method !== 'POST') return end(res, 405, 'method not allowed');
    const header = req.headers['x-outpost-launch'];
    const credential = typeof header === 'string' && header ? header : undefined;
    if (!credential) return end(res, 401, 'unauthorized');
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_FRAME) return void chunks.push(c);
      if (res.headersSent) return;
      res.on('finish', () => req.destroy());
      end(res, 413, 'too large', { connection: 'close' });
    });
    req.on('end', async () => {
      if (res.headersSent) return;
      let answer: string | undefined;
      try {
        answer = await d.hook(runtime, credential, Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        d.warn('hook_request_failed', { runtime, error: (e as Error).message });
        return end(res, 500, 'hook failed');
      }
      if (answer === undefined) return end(res, 401, 'unauthorized');
      end(res, 200, answer, { 'content-type': 'text/plain' });
    });
  });
  // A gate is held across daemon downtime, which Node's 300 s default would cut
  server.requestTimeout = 0;
  removeSocket(d.path);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(d.path, () => {
      server.off('error', reject);
      chmodSync(d.path, 0o600);
      resolve();
    });
  });
  server.on('error', (e) => d.warn('hook_endpoint_error', { error: e.message }));
  return server;
}

function end(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  if (!res.headersSent) res.writeHead(status, headers).end(body);
}
