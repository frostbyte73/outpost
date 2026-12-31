import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from '../server.js';
import type { WorkEngine } from '../work/engine.js';
import { binds, isComplete, rejectText, type DraftAdapters } from '../decisions/drafts.js';
import { UNDO_MS, type DecisionItem, type DecisionStore, type SequenceWithItems, type UserVerdict } from '../decisions/store.js';
import { engagedRouter, readJsonObject } from './util.js';

export interface DecisionRoutesDeps {
  store: DecisionStore;
  adapters: DraftAdapters;
  engine: Pick<WorkEngine, 'markEngaged'>;
  // The applier's in-flight set: a verdict waits while its sequence is being approved or another send-back is out
  inFlight: Set<string>;
  // False until sessions are adopted, when a session still mid-turn reads as idle to busy()
  ready(): boolean;
}

interface VerdictBody { verdict: UserVerdict; reason?: string; shownAt?: number; pressedAt?: number; version: number }

type Refusal = { status: number; text: string };

const VERDICTS: readonly string[] = ['accept', 'reject', 'undo'];

// The user's verdict on one decision; the job-scoped twin is a plan's, which has no step (storage.md D15)
export function registerDecisionRoutes(server: Server, deps: DecisionRoutesDeps): void {
  const route = engagedRouter(server, deps.engine);
  route('POST', '/api/work/jobs/:id/steps/:stepId/decisions/:itemId', (req, res) => handleVerdict(deps, req, res));
  route('POST', '/api/work/jobs/:id/decisions/:itemId', (req, res) => handleVerdict(deps, req, res));
}

async function handleVerdict(deps: DecisionRoutesDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const m = (req.url ?? '').split('?')[0]!.match(/^\/api\/work\/jobs\/([\w-][\w.-]*)(?:\/steps\/([\w-]+))?\/decisions\/([\w-]+)$/);
  if (!m) { refuse(res, { status: 404, text: 'not found' }); return; }
  const raw = await readJsonObject<Record<string, unknown>>(req, res);
  if (!raw) return;
  const found = deps.store.item(m[3]!);
  if (!found || found.sequence.jobId !== m[1] || found.sequence.stepId !== m[2]) { refuse(res, { status: 404, text: 'not found' }); return; }
  const body = parseVerdict(raw);
  if (typeof body === 'string') { refuse(res, { status: 400, text: body }); return; }
  if (!deps.ready()) { refuse(res, { status: 409, text: 'the daemon is still starting — try again in a moment' }); return; }
  if (deps.inFlight.has(found.sequence.id)) { refuse(res, { status: 409, text: 'this draft is being acted on — try again in a moment' }); return; }
  deps.inFlight.add(found.sequence.id);
  let result: Refusal | { sequence: SequenceWithItems; applyAt?: number };
  try { result = await applyVerdict(deps, found.sequence, found.item, body); } finally { deps.inFlight.delete(found.sequence.id); }
  if ('status' in result) { refuse(res, result); return; }
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(result));
}

function parseVerdict(raw: Record<string, unknown>): VerdictBody | string {
  if (typeof raw.verdict !== 'string' || !VERDICTS.includes(raw.verdict)) return 'verdict must be accept, reject or undo';
  if (!Number.isInteger(raw.version)) return 'version (integer) required';
  if (raw.verdict === 'reject' && (typeof raw.reason !== 'string' || !raw.reason.trim())) return 'reason required';
  for (const k of ['shownAt', 'pressedAt'] as const) {
    if (raw[k] !== undefined && !Number.isInteger(raw[k])) return `${k} must be an integer`;
  }
  return {
    verdict: raw.verdict as UserVerdict, version: raw.version as number,
    ...(typeof raw.reason === 'string' ? { reason: raw.reason.trim() } : {}),
    ...(raw.shownAt !== undefined ? { shownAt: raw.shownAt as number } : {}),
    ...(raw.pressedAt !== undefined ? { pressedAt: raw.pressedAt as number } : {}),
  };
}

// The verdict commits before its turn is sent; a send that fails takes the verdict back, so it can be given again
async function applyVerdict(deps: DecisionRoutesDeps, seq: SequenceWithItems, item: DecisionItem, body: VerdictBody):
  Promise<Refusal | { sequence: SequenceWithItems; applyAt?: number }> {
  const adapter = deps.adapters[seq.draftKind];
  const live = adapter.live(seq);
  if (!live || !binds(seq, live)) return { status: 409, text: 'this draft is no longer waiting on you' };
  // A reject is never queued behind a turn: the author reads it the moment it's recorded
  const busy = body.verdict === 'reject' ? adapter.busy(live) : undefined;
  if (busy) return { status: 409, text: busy };

  const decided = deps.store.decide({
    itemId: item.id, verdict: body.verdict, version: body.version, note: body.reason, shownAt: body.shownAt, pressedAt: body.pressedAt,
  });
  if (!decided.ok) return { status: 409, text: decided.reason };
  if (body.verdict === 'reject') {
    const sent = await adapter.sendBack(decided.sequence, live, rejectText(item, body.reason!))
      .catch((e: Error) => ({ ok: false as const, reason: e.message }));
    if (!sent.ok) {
      deps.store.retract(item.id, `send-back failed: ${sent.reason}`);
      return { status: 409, text: `the author could not be told, so the reject was not recorded: ${sent.reason}` };
    }
  }
  const { sequence } = decided;
  return isComplete(sequence) ? { sequence, applyAt: deps.store.lastEventAt(sequence) + UNDO_MS } : { sequence };
}

function refuse(res: ServerResponse, r: Refusal): void {
  res.statusCode = r.status;
  res.end(r.text);
}
