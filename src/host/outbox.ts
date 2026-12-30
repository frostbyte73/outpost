import { MAX_FRAME, type EventFrame, type HostFrame, type LiveFrame, type OutEntry } from './protocol.js';

const WARN_AT = 10_000;

interface SessionBuffer {
  nextSeq: number;
  entries: EventFrame[];
  ended: boolean;
  warned: boolean;
}

// Every session's numbered entries, kept until the daemon acks them; an ended session's go once acked.
export class Outbox {
  private readonly bufs = new Map<string, SessionBuffer>();
  private send?: (f: HostFrame) => void;

  constructor(private readonly warn: (event: string, fields: Record<string, unknown>) => void) {}

  // Replaying what's unacked is the listener's job, after its hello.
  attach(send: (f: HostFrame) => void): void {
    this.send = send;
  }

  detach(): void {
    this.send = undefined;
  }

  // False when no daemon is attached or the frame can't be encoded, so a gate denies rather than throws
  live(f: LiveFrame): boolean {
    if (!this.send) return false;
    try {
      this.send(f);
      return true;
    } catch (e) {
      this.warn('live_frame_failed', { t: f.t, error: (e as Error).message });
      return false;
    }
  }

  // A respawn keeps the id's unacked entries and numbers on, never reusing a seq the daemon may hold
  open(id: string, firstSeq = 1): void {
    const buf = this.bufs.get(id);
    if (!buf) return void this.bufs.set(id, { nextSeq: firstSeq, entries: [], ended: false, warned: false });
    buf.nextSeq = Math.max(buf.nextSeq, firstSeq);
    buf.ended = false;
  }

  append(id: string, entry: OutEntry): void {
    const buf = this.bufs.get(id);
    if (!buf) throw new Error(`outbox: session ${id} was never opened`);
    const at = new Date().toISOString();
    let f: EventFrame = { t: 'event', session_id: id, seq: buf.nextSeq, at, entry };
    // A buffered frame that can't be encoded would throw on every replay, so it never enters the buffer
    const bytes = Buffer.byteLength(JSON.stringify(f));
    if (bytes > MAX_FRAME) {
      f = { ...f, entry: { k: 'error', message: `${entry.k} entry of ${bytes} bytes dropped: over the frame limit` } };
      this.warn('outbox_oversize', { session_id: id, k: entry.k, bytes });
    }
    buf.nextSeq++;
    buf.entries.push(f);
    if (buf.entries.length > WARN_AT && !buf.warned) {
      buf.warned = true;
      this.warn('outbox_large', { session_id: id, unacked: buf.entries.length });
    }
    this.send?.(f);
  }

  has(id: string): boolean {
    return this.bufs.has(id);
  }

  ack(id: string, seq: number): void {
    const buf = this.bufs.get(id);
    if (!buf) return;
    buf.entries = buf.entries.filter((f) => f.seq > seq);
    if (buf.ended && !buf.entries.length) this.bufs.delete(id);
  }

  end(id: string): void {
    const buf = this.bufs.get(id);
    if (!buf) return;
    buf.ended = true;
    if (!buf.entries.length) this.bufs.delete(id);
  }

  unacked(): EventFrame[] {
    return [...this.bufs.values()].flatMap((b) => b.entries);
  }
}
