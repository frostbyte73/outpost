import type { OutpostDb } from '../db/store.js';
import { FrameTooLarge, type McpFrame, type ServerFrame } from '../host/protocol.js';
import type { McpDispatch } from '../mcp-server.js';
import type { McpHandler } from './client.js';

// The host never replays a call past its gate budget, so a day-old row can't be asked for again
const RETAIN_MS = 24 * 3600_000;

type Answer = { result: unknown } | { error: string };
interface Row { boot: string; done: number; result: string | null; error: string | null }

export interface McpCallsDeps {
  db: OutpostDb;
  boot: string;
  // Over HTTP the per-boot secret kept out sessions this daemon never started; the host vouches for every session it holds
  owns: (sessionId: string) => boolean;
  dispatch: (sessionId: string) => McpDispatch;
  send: (f: ServerFrame) => boolean;
  attached: () => boolean;
  now?: () => number;
  log?: (msg: string) => void;
}

// Runs each relayed outpost MCP call at most once per call_id: its row goes in before the handler, so a replay is answered from the ledger
export class McpCalls implements McpHandler {
  private readonly running = new Map<string, Promise<Answer>>();
  private buffer: McpFrame[] = [];
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly d: McpCallsDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((m) => console.log(`[mcp-calls] ${m}`));
    try {
      d.db.write((tx) => tx.run('DELETE FROM mcp_calls WHERE at < ?', [this.now() - RETAIN_MS]));
    } catch (e) {
      this.log(`pruning old calls failed: ${(e as Error).message}`);
    }
  }

  onFrame(f: McpFrame): void {
    if (this.d.attached()) void this.handle(f);
    else this.buffer.push(f);
  }

  onReplayDone(): void {
    const frames = this.buffer;
    this.buffer = [];
    for (const f of frames) void this.handle(f);
  }

  onDetach(): void {
    this.buffer = [];
  }

  private async handle(f: McpFrame): Promise<void> {
    let a: Answer;
    try {
      a = await this.answer(f);
    } catch (e) {
      // Only the ledger read can throw here, and it comes before the handler
      this.log(`could not look up ${f.tool} ${f.call_id.slice(0, 8)}: ${(e as Error).message}`);
      a = { error: 'not run: ledger unavailable' };
    }
    this.reply(f.call_id, a);
  }

  // Synchronous up to the running entry, so a duplicate frame in the same tick finds it
  private answer(f: McpFrame): Answer | Promise<Answer> {
    const live = this.running.get(f.call_id);
    if (live) return live;
    const row = this.d.db.get<Row>('SELECT boot, done, result, error FROM mcp_calls WHERE call_id = ?', [f.call_id]);
    if (row && Number(row.done)) return row.error !== null ? { error: row.error } : { result: JSON.parse(row.result ?? 'null') };
    if (!this.d.owns(f.session_id)) return { error: 'session not owned by this daemon; not run' };
    // Its side effects may have landed, so it is never run again
    if (row) {
      return this.finish(f.call_id, {
        error: row.boot === this.d.boot ? 'ran, but its answer was not saved; not re-run' : 'interrupted by a daemon restart; not re-run',
      });
    }
    if (Date.parse(f.expires_at) <= this.now()) return { error: 'expired before the daemon ran it; not run' };
    try {
      this.d.db.write((tx) => tx.run(
        'INSERT INTO mcp_calls (call_id, session_id, tool, boot, at) VALUES (?, ?, ?, ?, ?)',
        [f.call_id, f.session_id, f.tool, this.d.boot, this.now()],
      ));
    } catch (e) {
      this.log(`could not record ${f.tool} ${f.call_id.slice(0, 8)}: ${(e as Error).message}`);
      return { error: 'not run: ledger unavailable' };
    }
    const p = this.run(f)
      .then((a) => this.finish(f.call_id, a))
      .finally(() => this.running.delete(f.call_id));
    this.running.set(f.call_id, p);
    return p;
  }

  private async run(f: McpFrame): Promise<Answer> {
    const tools = this.d.dispatch(f.session_id);
    const handler = Object.hasOwn(tools, f.tool) ? tools[f.tool] : undefined;
    if (!handler) return { error: `unknown tool: ${f.tool}` };
    try {
      return { result: await handler(f.args ?? {}) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  // Answers even when the write fails: a later boot reads the unfinished row as interrupted, so the call still never re-runs
  private finish(callId: string, a: Answer): Answer {
    try {
      this.d.db.write((tx) => tx.run(
        'UPDATE mcp_calls SET done = 1, result = ?, error = ? WHERE call_id = ?',
        'error' in a ? [null, a.error, callId] : [JSON.stringify(a.result ?? null), null, callId],
      ));
    } catch (e) {
      this.log(`could not finish ${callId.slice(0, 8)}: ${(e as Error).message}`);
    }
    return a;
  }

  // A false send means detached; the answer waits in the ledger for the host's replay
  private reply(callId: string, a: Answer): void {
    try {
      this.d.send({ t: 'mcp_result', call_id: callId, ...a });
    } catch (e) {
      this.log(`could not relay the answer to ${callId.slice(0, 8)}: ${(e as Error).message}`);
      const error = e instanceof FrameTooLarge ? 'result too large to relay' : 'result could not be relayed';
      try {
        this.d.send({ t: 'mcp_result', call_id: callId, error });
      } catch (e2) {
        this.log(`could not relay an error to ${callId.slice(0, 8)}: ${(e2 as Error).message}`);
      }
    }
  }
}
