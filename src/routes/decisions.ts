import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from '../server.js';
import type { WorkEngine } from '../work/engine.js';
import { answering, binds, isComplete, sendNext, type DraftAdapters } from '../decisions/drafts.js';
import { UNDO_MS, type DecisionItem, type DecisionStore, type SequenceWithItems, type UserVerdict } from '../decisions/store.js';
import { itemContext, itemView } from '../decisions/snapshot.js';
import { sequenceRows, singleDrafts, singleRow, summarize } from '../decisions/stats.js';
import type { JobQueue } from '../work/work-queue.js';
import { engagedRouter, readJsonObject } from './util.js';

export interface DecisionRoutesDeps {
  store: DecisionStore;
  adapters: DraftAdapters;
  engine: Pick<WorkEngine, 'markEngaged'>;
  jobs: Pick<JobQueue, 'get' | 'list' | 'readEvents'>;
  // The applier's in-flight set: a verdict waits while its sequence is being approved or another send-back is out
  inFlight: Set<string>;
  // False until sessions are adopted, when a session still mid-turn reads as idle to busy()
  ready(): boolean;
}

interface VerdictBody { verdict: UserVerdict; reason?: string; shownAt?: number; pressedAt?: number; version: number }

type Refusal = { status: number; text: string };
type Result = Refusal | Record<string, unknown>;

const VERDICTS: readonly string[] = ['accept', 'reject', 'ask', 'undo'];
const MAX_ASK = 16384;
const ITEM = /^\/api\/work\/jobs\/([\w-][\w.-]*)(?:\/steps\/([\w-]+))?\/decisions\/([\w-]+)(\/thread)?$/;
const SEQUENCE = /^\/api\/work\/jobs\/([\w-][\w.-]*)(?:\/steps\/([\w-]+))?\/decision-sequences\/([\w-]+)$/;

// The user's verdict on one decision, or on the whole draft; the job-scoped twins are a plan's, which has no step (storage.md D15)
export function registerDecisionRoutes(server: Server, deps: DecisionRoutesDeps): void {
  const route = engagedRouter(server, deps.engine);
  route('POST', '/api/work/jobs/:id/steps/:stepId/decisions/:itemId', (req, res) => handleVerdict(deps, req, res));
  route('POST', '/api/work/jobs/:id/decisions/:itemId', (req, res) => handleVerdict(deps, req, res));
  route('POST', '/api/work/jobs/:id/steps/:stepId/decision-sequences/:sequenceId', (req, res) => handleSequenceVerdict(deps, req, res));
  route('POST', '/api/work/jobs/:id/decision-sequences/:sequenceId', (req, res) => handleSequenceVerdict(deps, req, res));
  // Reading a thread or a decision isn't taking part in the step, so neither marks the job engaged
  server.route('GET', '/api/work/jobs/:id/steps/:stepId/decisions/:itemId/thread', async (req, res) => handleThread(deps, req, res));
  server.route('GET', '/api/work/jobs/:id/decisions/:itemId/thread', async (req, res) => handleThread(deps, req, res));
  server.route('GET', '/api/work/jobs/:id/steps/:stepId/decisions/:itemId', async (req, res) => handleItem(deps, req, res));
  server.route('GET', '/api/work/jobs/:id/decisions/:itemId', async (req, res) => handleItem(deps, req, res));
  server.route('GET', '/api/decisions/stats', async (req, res) => handleStats(deps, req, res));
}

const DAY_MS = 86_400_000;

// Per draft how it was decided, or with summary=1 the medians per action over the last `days` (default 7)
function handleStats(deps: DecisionRoutesDeps, req: IncomingMessage, res: ServerResponse): void {
  const q = new URL(req.url ?? '', 'http://internal').searchParams;
  const jobId = q.get('jobId') || undefined;
  const action = q.get('action') || undefined;
  const summary = q.get('summary') === '1';
  const rawDays = q.get('days');
  const days = rawDays === null ? (summary ? 7 : undefined) : Number(rawDays);
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365)) {
    refuse(res, { status: 400, text: 'days must be an integer from 1 to 365' });
    return;
  }
  const sinceMs = days === undefined ? undefined : Date.now() - days * DAY_MS;
  const found = jobId ? deps.jobs.get(jobId) : undefined;
  const jobs = (jobId ? (found ? [found] : []) : deps.jobs.list()).filter((j) => sinceMs === undefined || j.updatedAt >= sinceMs);
  const src = deps.store.statsSource({ jobId, sinceMs });
  const events = new Map(jobs.map((j) => [j.id, deps.jobs.readEvents(j.id, -1)]));
  const seqRows = sequenceRows(src, new Map(jobs.map((j) => [j.id, j])), events);
  const rows = [...seqRows, ...singleDrafts(jobs, events, src.sequences).map(singleRow)]
    .filter((r) => (!action || r.action === action) && (sinceMs === undefined || r.submitted_at >= sinceMs))
    .sort((a, b) => b.submitted_at - a.submitted_at);
  respond(res, summary ? { summary: summarize(rows, sinceMs!), days } : { rows });
}

// The whole passage, which the job snapshot cuts to 8 KB and sends for the current decision only
function handleItem(deps: DecisionRoutesDeps, req: IncomingMessage, res: ServerResponse): void {
  const found = findItem(deps, req);
  if (!found) { refuse(res, { status: 404, text: 'not found' }); return; }
  respond(res, { item: itemView(found.item, itemContext(deps.store, found.sequence), 'full') });
}

function findItem(deps: DecisionRoutesDeps, req: IncomingMessage) {
  const m = path(req).match(ITEM);
  const found = m ? deps.store.item(m[3]!) : undefined;
  return found && found.sequence.jobId === m![1] && found.sequence.stepId === m![2] ? found : undefined;
}

async function handleVerdict(deps: DecisionRoutesDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readJsonObject<Record<string, unknown>>(req, res);
  if (!raw) return;
  const found = findItem(deps, req);
  if (!found) { refuse(res, { status: 404, text: 'not found' }); return; }
  const body = parseVerdict(raw);
  if (typeof body === 'string') { refuse(res, { status: 400, text: body }); return; }
  respond(res, await withLock(deps, found.sequence.id, () => applyVerdict(deps, found.sequence, found.item, body)));
}

async function handleSequenceVerdict(deps: DecisionRoutesDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readJsonObject<Record<string, unknown>>(req, res);
  if (!raw) return;
  const m = path(req).match(SEQUENCE);
  const seq = m ? deps.store.sequence(m[3]!) : undefined;
  if (!seq || seq.jobId !== m![1] || seq.stepId !== m![2]) { refuse(res, { status: 404, text: 'not found' }); return; }
  if (raw.verdict !== 'decline' && raw.verdict !== 'undo') { refuse(res, { status: 400, text: 'verdict must be decline or undo' }); return; }
  if (!Number.isInteger(raw.version)) { refuse(res, { status: 400, text: 'version (integer) required' }); return; }
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
  if (raw.verdict === 'decline' && !reason) { refuse(res, { status: 400, text: 'reason required' }); return; }
  respond(res, await withLock(deps, seq.id, async () => applySequenceVerdict(deps, seq, raw.verdict as 'decline' | 'undo', raw.version as number, reason)));
}

function handleThread(deps: DecisionRoutesDeps, req: IncomingMessage, res: ServerResponse): void {
  const found = findItem(deps, req);
  if (!found) { refuse(res, { status: 404, text: 'not found' }); return; }
  respond(res, { itemId: found.item.id, messages: deps.store.threadView(found.item.id) });
}

function parseVerdict(raw: Record<string, unknown>): VerdictBody | string {
  if (typeof raw.verdict !== 'string' || !VERDICTS.includes(raw.verdict)) return 'verdict must be accept, reject, ask or undo';
  if (!Number.isInteger(raw.version)) return 'version (integer) required';
  if (raw.verdict === 'reject' && (typeof raw.reason !== 'string' || !raw.reason.trim())) return 'reason required';
  if (raw.verdict === 'ask' && (typeof raw.text !== 'string' || !raw.text.trim() || raw.text.length > MAX_ASK)) return `text required, at most ${MAX_ASK} characters`;
  for (const k of ['shownAt', 'pressedAt'] as const) {
    if (raw[k] !== undefined && !Number.isInteger(raw[k])) return `${k} must be an integer`;
  }
  const reason = raw.verdict === 'ask' ? raw.text : raw.reason;
  return {
    verdict: raw.verdict as UserVerdict, version: raw.version as number,
    ...(typeof reason === 'string' ? { reason: reason.trim() } : {}),
    ...(raw.shownAt !== undefined ? { shownAt: raw.shownAt as number } : {}),
    ...(raw.pressedAt !== undefined ? { pressedAt: raw.pressedAt as number } : {}),
  };
}

async function withLock(deps: DecisionRoutesDeps, sequenceId: string, fn: () => Promise<Result>): Promise<Result> {
  if (!deps.ready()) return { status: 409, text: 'the daemon is still starting — try again in a moment' };
  if (deps.inFlight.has(sequenceId)) return { status: 409, text: 'this draft is being acted on — try again in a moment' };
  deps.inFlight.add(sequenceId);
  try { return await fn(); } finally { deps.inFlight.delete(sequenceId); }
}

// The verdict commits before its turn is sent. Behind a busy author it waits for the sweep where the kind queues, else it's refused
async function applyVerdict(deps: DecisionRoutesDeps, seq: SequenceWithItems, item: DecisionItem, body: VerdictBody): Promise<Result> {
  const adapter = deps.adapters[seq.draftKind];
  const live = adapter.live(seq);
  if (!live || !binds(seq, live)) return { status: 409, text: 'this draft is no longer waiting on you' };
  if (body.verdict === 'ask' && !adapter.ask) return { status: 409, text: "Ask isn't available on this draft yet — Reject with your question" };
  const turn = body.verdict === 'reject' || body.verdict === 'ask';
  const busy = adapter.busy(live);
  if (busy && turn && !adapter.queues?.(live)) return { status: 409, text: busy };
  const blocker = (body.verdict === 'accept' || body.verdict === 'ask') && busy ? answering(deps.store, seq, item) : undefined;
  if (blocker) return { status: 409, text: `wait — the author is revising decision ${blocker.position}` };

  const decided = deps.store.decide({
    itemId: item.id, verdict: body.verdict, version: body.version, note: body.reason, shownAt: body.shownAt, pressedAt: body.pressedAt,
  });
  if (!decided.ok) return { status: 409, text: decided.reason };
  while (turn) {
    const now = deps.store.sequence(seq.id)!;
    const fresh = adapter.live(now);
    const sent = fresh && binds(now, fresh) ? await sendNext(deps.store, adapter, now, fresh) : undefined;
    if (!sent) break;
    if (sent.verdictId !== decided.verdict.id) continue;
    if (sent.outcome.ok) break;
    return { status: 409, text: `the author could not be told, so the ${body.verdict} was not recorded: ${sent.outcome.reason}` };
  }
  const sequence = deps.store.sequence(seq.id)!;
  const queued = turn && deps.store.verdict(decided.verdict.id)?.sentAt === undefined;
  const at = decided.verdict.at;
  return isComplete(sequence) ? { sequence, queued, at, applyAt: deps.store.lastEventAt(sequence) + UNDO_MS } : { sequence, queued, at };
}

// A Decline lands after its undo window, through the sweep, so a restart inside the window still applies it
async function applySequenceVerdict(deps: DecisionRoutesDeps, seq: SequenceWithItems, verdict: 'decline' | 'undo', version: number, reason: string):
  Promise<Result> {
  if (verdict === 'undo') {
    const undone = deps.store.undoDecline(seq.id);
    return undone.ok ? { sequence: undone.sequence } : { status: 409, text: undone.reason };
  }
  const adapter = deps.adapters[seq.draftKind];
  const live = adapter.live(seq);
  if (!live || !binds(seq, live)) return { status: 409, text: 'this draft is no longer waiting on you' };
  const busy = adapter.busy(live);
  if (busy) return { status: 409, text: busy };
  // A pending self-approval applies when the author's turn ends, outside the store, so it would ship the declined draft
  if (live.selfApproving) return { status: 409, text: 'the author is approving its own draft — wait for its turn to end' };
  const declined = deps.store.decline(seq.id, version, reason);
  if (!declined.ok) return { status: 409, text: declined.reason };
  return { sequence: declined.sequence, applyAt: declined.verdict.at + UNDO_MS };
}

const path = (req: IncomingMessage) => (req.url ?? '').split('?')[0]!;

function respond(res: ServerResponse, r: Result): void {
  if (typeof r.status === 'number' && typeof r.text === 'string') { refuse(res, r as Refusal); return; }
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(r));
}

function refuse(res: ServerResponse, r: Refusal): void {
  res.statusCode = r.status;
  res.end(r.text);
}
