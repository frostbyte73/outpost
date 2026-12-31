import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleMcpRequest, OUTPOST_MCP_TOOLS, type McpDispatch } from '../mcp-server.js';
import { MAX_FRAME } from './protocol.js';

export interface McpEndpointDeps {
  owner: (credential: string) => string | undefined;
  call: (owner: string, tool: string, args: Record<string, unknown>) => Promise<unknown>;
  warn: (event: string, fields: Record<string, unknown>) => void;
}

// Agents' outpost MCP server: loopback only, each request proven by its session's launch credential
export async function startMcpEndpoint(d: McpEndpointDeps): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    req.on('error', () => {});
    if (req.method !== 'POST' || req.url !== '/mcp') return end(res, 404, 'not found');
    const header = req.headers['x-outpost-launch'];
    const credential = typeof header === 'string' ? header : undefined;
    if (!credential || !d.owner(credential)) return end(res, 401, 'unauthorized');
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
      // Resolved again per call: the session may have been stopped or respawned while the body or an earlier batch element was pending
      const dispatch: McpDispatch = Object.fromEntries(OUTPOST_MCP_TOOLS.map((t) => [t.name, (args: Record<string, unknown>) => {
        const owner = d.owner(credential);
        return owner ? d.call(owner, t.name, args) : Promise.reject(new Error('Outpost session has ended; not run'));
      }]));
      const reply = await handleMcpRequest(Buffer.concat(chunks).toString('utf8'), OUTPOST_MCP_TOOLS, dispatch);
      res.writeHead(reply.status, reply.headers).end(reply.body);
    });
  });
  // A call is held across daemon downtime, which Node's 300 s default would cut
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  // An unhandled accept error (EMFILE) would otherwise throw and take every session down with the host
  server.on('error', (e) => d.warn('mcp_endpoint_error', { error: e.message }));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
}

function end(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  if (!res.headersSent) res.writeHead(status, headers).end(body);
}
