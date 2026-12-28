import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { request } from 'node:http';
import WebSocket from 'ws';
import { Server } from '../../src/server.js';
import { freePort } from '../e2e/harness/port.js';

const PEER = 'https://peer.example:8443';
const EVIL = 'https://evil.example';

function send(port: number, method: string, origin: string): Promise<{ status: number; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/ping', method, headers: { origin } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function upgrade(port: number, origin?: string): Promise<'open' | number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/x`, origin ? { origin } : {});
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', reject);
  });
}

describe('Server peer-origin allowlist', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    port = await freePort();
    server = new Server({ httpPort: port, heartbeatMs: 0, peerOrigins: [PEER] });
    server.route('GET', '/ping', (_req, res) => { res.statusCode = 200; res.end('pong'); });
    await server.listen();
  });
  afterAll(() => server.close());

  it('echoes a listed origin and answers its preflight', async () => {
    const get = await send(port, 'GET', PEER);
    expect(get.status).toBe(200);
    expect(get.headers['access-control-allow-origin']).toBe(PEER);
    expect(get.headers.vary).toBe('Origin');

    const pre = await send(port, 'OPTIONS', PEER);
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe(PEER);
    expect(pre.headers['access-control-allow-methods']).toContain('POST');
    expect(pre.headers['access-control-allow-headers']).toBe('content-type');
  });

  it('gives an unlisted origin no CORS headers', async () => {
    const get = await send(port, 'GET', EVIL);
    expect(get.headers['access-control-allow-origin']).toBeUndefined();
    const pre = await send(port, 'OPTIONS', EVIL);
    expect(pre.status).toBe(404);
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('accepts WS upgrades with no origin, same origin or a listed origin, and refuses others', async () => {
    expect(await upgrade(port)).toBe('open');
    expect(await upgrade(port, `http://127.0.0.1:${port}`)).toBe('open');
    expect(await upgrade(port, PEER)).toBe('open');
    expect(await upgrade(port, EVIL)).toBe(403);
  });
});
