import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostServices, listen } from '../../src/host/listener.js';
import { encodeFrame, FrameDecoder, PROTOCOL, type ServerFrame } from '../../src/host/protocol.js';

const auth: ServerFrame = { t: 'auth', secret: 's3cret', boot: 'b1', protocols: [PROTOCOL] };

describe('host listener handshake', () => {
  let dir: string;
  let sock: string;
  let server: Server;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'oh-'));
    sock = join(dir, 'h.sock');
    server = listen({ secret: 's3cret', version: '0.0.0', ...hostServices(dir, () => {}) });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function exchange(frame: ServerFrame): Promise<{ frames: unknown[]; bytes: number }> {
    return new Promise((resolve) => {
      const client = connect(sock);
      const decoder = new FrameDecoder();
      const frames: unknown[] = [];
      let bytes = 0;
      client.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        frames.push(...decoder.push(chunk));
        if (frames.some((f) => (f as { t: string }).t === 'replay_done')) client.destroy();
      });
      client.on('close', () => resolve({ frames, bytes }));
      client.write(encodeFrame(frame));
    });
  }

  it('answers a correct auth with hello then replay_done', async () => {
    const { frames } = await exchange(auth);
    expect(frames).toEqual([{ t: 'hello', host_version: '0.0.0', protocol: PROTOCOL, sessions: [] }, { t: 'replay_done' }]);
  });

  it('closes a wrong secret without replying', async () => {
    expect((await exchange({ ...auth, secret: 'nope' })).bytes).toBe(0);
  });
});
