import type { Socket } from 'node:net';

export const PROTOCOL = 1;
export const MAX_FRAME = 16 * 1024 * 1024;

export type ServerFrame = { t: 'auth'; secret: string; boot: string; protocols: number[] };
export type HelloFrame = { t: 'hello'; host_version: string; protocol: number; sessions: string[] };
export type ErrorFrame =
  | { t: 'error'; code: 'protocol'; protocol: number }
  | { t: 'error'; code: 'unknown_frame'; ref: string };
export type HostFrame = HelloFrame | { t: 'replay_done' } | ErrorFrame;

export class FrameTooLarge extends Error {}

export function encodeFrame(frame: HostFrame | ServerFrame): Buffer {
  const body = Buffer.from(JSON.stringify(frame), 'utf8');
  if (body.length > MAX_FRAME) throw new FrameTooLarge(`frame of ${body.length} bytes`);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: unknown[] = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > MAX_FRAME) throw new FrameTooLarge(`frame of ${len} bytes`);
      if (this.buf.length < 4 + len) break;
      frames.push(JSON.parse(this.buf.subarray(4, 4 + len).toString('utf8')));
      this.buf = this.buf.subarray(4 + len);
    }
    return frames;
  }
}

export function frameStream(socket: Socket, onFrame: (frame: unknown) => void): void {
  const decoder = new FrameDecoder();
  socket.on('data', (chunk: Buffer) => {
    let frames: unknown[];
    try {
      frames = decoder.push(chunk);
    } catch (e) {
      socket.destroy(e as Error);
      return;
    }
    for (const f of frames) {
      if (socket.destroyed || socket.writableEnded) return;
      onFrame(f);
    }
  });
}
