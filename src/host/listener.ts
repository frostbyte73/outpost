import { timingSafeEqual } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { encodeFrame, frameStream, PROTOCOL, type HostFrame } from './protocol.js';

export interface ListenerDeps {
  secret: string;
  version: string;
}

export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

// One daemon is attached at a time; a newer auth closes the older connection
export function listen(d: ListenerDeps): Server {
  let attached: Socket | undefined;
  return createServer((socket) => {
    let authed = false;
    const send = (f: HostFrame) => {
      if (socket.write(encodeFrame(f)) || socket.isPaused()) return;
      socket.pause();
      socket.once('drain', () => socket.resume());
    };
    socket.on('error', (e) => log('socket_error', { error: e.message }));
    socket.on('close', () => {
      if (attached !== socket) return;
      attached = undefined;
      log('host_detached');
    });
    frameStream(socket, (raw) => {
      const f = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      if (authed) return void send({ t: 'error', code: 'unknown_frame', ref: typeof f.t === 'string' ? f.t.slice(0, 64) : '' });
      if (f.t !== 'auth' || !secretMatches(d.secret, f.secret)) {
        log('auth_rejected');
        return void socket.destroy();
      }
      if (!Array.isArray(f.protocols) || !f.protocols.includes(PROTOCOL)) {
        return void socket.end(encodeFrame({ t: 'error', code: 'protocol', protocol: PROTOCOL }));
      }
      authed = true;
      attached?.destroy();
      attached = socket;
      send({ t: 'hello', host_version: d.version, protocol: PROTOCOL, sessions: [] });
      send({ t: 'replay_done' });
      log('host_attached', { boot: f.boot });
    });
  });
}

function secretMatches(want: string, got: unknown): boolean {
  if (!want || typeof got !== 'string') return false;
  const a = Buffer.from(want);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}
