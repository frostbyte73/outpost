import { describe, expect, it } from 'vitest';
import { Outbox } from '../../src/host/outbox.js';
import type { HostFrame } from '../../src/host/protocol.js';

const seqs = (o: Outbox, id: string) => o.unacked().filter((f) => f.session_id === id).map((f) => f.seq);
const ended = { k: 'turn_ended' } as const;

describe('host outbox', () => {
  it('numbers each session contiguously and on its own', () => {
    const o = new Outbox(() => {});
    o.open('a');
    o.open('b');
    o.append('a', ended);
    o.append('b', ended);
    o.append('a', ended);
    expect(seqs(o, 'a')).toEqual([1, 2]);
    expect(seqs(o, 'b')).toEqual([1]);
  });

  it('drops only what an ack covers and keeps the rest in order', () => {
    const o = new Outbox(() => {});
    o.open('a');
    for (let i = 0; i < 4; i++) o.append('a', ended);
    o.ack('a', 2);
    expect(seqs(o, 'a')).toEqual([3, 4]);
  });

  it('numbers a respawn on from the higher of first_seq and its own next seq, keeping unacked entries', () => {
    const o = new Outbox(() => {});
    o.open('a');
    for (let i = 0; i < 4; i++) o.append('a', ended);
    o.open('a', 2);
    o.append('a', ended);
    o.open('a', 10);
    o.append('a', ended);
    expect(seqs(o, 'a')).toEqual([1, 2, 3, 4, 5, 10]);
  });

  it('holds entries appended while detached and sends live once attached', () => {
    const o = new Outbox(() => {});
    const sent: HostFrame[] = [];
    o.open('a');
    o.append('a', ended);
    o.attach((f) => sent.push(f));
    expect(sent).toEqual([]);
    expect(seqs(o, 'a')).toEqual([1]);
    o.append('a', ended);
    expect(sent.map((f) => f.t === 'event' && f.seq)).toEqual([2]);
  });

  it('forgets an ended session only once its last entry is acked', () => {
    const o = new Outbox(() => {});
    o.open('a');
    o.append('a', ended);
    o.append('a', ended);
    o.end('a');
    expect(seqs(o, 'a')).toEqual([1, 2]);
    o.ack('a', 2);
    o.open('a');
    o.append('a', ended);
    expect(seqs(o, 'a')).toEqual([1]);
  });
});
