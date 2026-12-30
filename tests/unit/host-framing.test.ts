import { describe, it, expect } from 'vitest';
import { encodeFrame, FrameDecoder, FrameTooLarge, MAX_FRAME, type HostFrame } from '../../src/host/protocol.js';

describe('host framing', () => {
  it('round-trips a frame with multi-byte UTF-8', () => {
    const frame: HostFrame = { t: 'hello', host_version: 'é—ü', protocol: 1, sessions: ['s'] };
    expect(new FrameDecoder().push(encodeFrame(frame))).toEqual([frame]);
  });

  it('reassembles frames fed one byte at a time', () => {
    const bytes = Buffer.concat([encodeFrame({ t: 'replay_done' }), encodeFrame({ t: 'error', code: 'protocol', protocol: 1 })]);
    const decoder = new FrameDecoder();
    const out: unknown[] = [];
    for (const b of bytes) out.push(...decoder.push(Buffer.from([b])));
    expect(out).toEqual([{ t: 'replay_done' }, { t: 'error', code: 'protocol', protocol: 1 }]);
  });

  it('refuses an oversize frame on encode and on a header alone', () => {
    expect(() => encodeFrame({ t: 'error', code: 'unknown_frame', ref: 'x'.repeat(MAX_FRAME) })).toThrow(FrameTooLarge);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(MAX_FRAME + 1);
    expect(() => new FrameDecoder().push(head)).toThrow(FrameTooLarge);
  });
});
