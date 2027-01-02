import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { HostClient } from '../../src/host-client/client.js';
import { hostServices, listen } from '../../src/host/listener.js';
import { hostPaths } from '../../src/host/paths.js';

describe('HostClient', () => {
  let dir: string;
  let server: Server;
  let mcp: HttpServer;
  let client: HostClient | undefined;
  let connections: number;
  const lines: string[] = [];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ohc-'));
    const p = hostPaths(dir);
    mkdirSync(p.stateDir);
    lines.length = 0;
    connections = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const services = await hostServices(dir, () => {});
    mcp = services.mcp;
    server = listen({ secret: 's3cret', version: '0.0.0', ...services });
    server.on('connection', () => connections++);
    await new Promise<void>((resolve) => server.listen(p.sockPath, resolve));
  });

  afterEach(async () => {
    client?.close();
    vi.restoreAllMocks();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mcp.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function startClient(secret: string): HostClient {
    writeFileSync(hostPaths(dir).secretPath, secret);
    client = new HostClient({ runtimeDir: dir, db: openScratchDb(), retryMs: 20, log: (m) => lines.push(m) });
    client.start();
    return client;
  }

  it('attaches with the right secret', async () => {
    const c = startClient('s3cret');
    await vi.waitFor(() => expect(c.isAttached).toBe(true));
    expect(c.hostVersion).toBe('0.0.0');
  });

  it('logs a rejected secret once across retries and never exits', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const c = startClient('wrong');
    await vi.waitFor(() => expect(connections).toBeGreaterThanOrEqual(3));
    expect(lines.filter((l) => l.includes('rejected our secret'))).toHaveLength(1);
    expect(c.isAttached).toBe(false);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('HostClient protocol mismatch', () => {
  it('tells the daemon each time a host speaks a protocol it can\'t', async () => {
    const { createServer } = await import('node:net');
    const { encodeFrame } = await import('../../src/host/protocol.js');
    const dir = mkdtempSync(join(tmpdir(), 'ohc-mm-'));
    const p = hostPaths(dir);
    mkdirSync(p.stateDir);
    writeFileSync(p.secretPath, 's');
    const fake = createServer((s) => {
      s.once('data', () => s.write(encodeFrame({ t: 'hello', host_version: '1', protocol: 99, sessions: [] } as never)));
      s.on('error', () => {});
    });
    await new Promise<void>((r) => fake.listen(p.sockPath, r));
    const onProtocolMismatch = vi.fn();
    const c = new HostClient({ runtimeDir: dir, db: openScratchDb(), retryMs: 20, log: () => {}, onProtocolMismatch });
    c.start();
    await vi.waitFor(() => expect(onProtocolMismatch.mock.calls.length).toBeGreaterThanOrEqual(2));
    c.close();
    await new Promise((r) => fake.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
});
