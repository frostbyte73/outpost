import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from '../server.js';
import type { JobQueue } from '../work/work-queue.js';
import type { WorkEngine } from '../work/engine.js';
import { serializeJob } from '../work/job-liveness.js';
import { draftDiagramSources, parseAuthorDraft } from '../work/author-draft.js';
import { engagedRouter, readJsonObject, sendThemedDiagram } from './util.js';

export interface AuthorDraftRoutesDeps {
  jobQueue: JobQueue;
  engine: WorkEngine;
}

const notFound = (res: ServerResponse): void => { res.statusCode = 404; res.end('not found'); };

// Conversational steps: the user's approve click is the only way one resolves.
export function registerAuthorDraftRoutes(server: Server, deps: AuthorDraftRoutesDeps): void {
  const { jobQueue, engine } = deps;

  async function approveDraft(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const m = (req.url ?? '').split('?')[0]!.match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/approve-draft$/);
    if (!m) { notFound(res); return; }
    const [, jobId, stepId] = m as unknown as [string, string, string];
    const body = await readJsonObject<{ version?: unknown }>(req, res);
    if (!body) return;
    if (!Number.isInteger(body.version)) { res.statusCode = 400; res.end('version (integer) required'); return; }
    if (!jobQueue.get(jobId)) { notFound(res); return; }
    const result = engine.approveAuthorDraft(jobId, stepId, body.version as number);
    if (!result.ok) { res.statusCode = result.status; res.end(result.reason); return; }
    const job = serializeJob(jobQueue.get(jobId)!, (id) => engine.isSessionWorking(id), (j) => engine.launchStatusFor(j));
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job }));
  }

  async function draftDiagram(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '', 'http://internal');
    const m = url.pathname.match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/draft-diagram\/(\d+)\.svg$/);
    if (!m) { notFound(res); return; }
    const step = jobQueue.get(m[1]!)?.steps.find((s) => s.id === m[2]!);
    const parsed = step?.type === 'action' && step.authorDraft ? parseAuthorDraft(step.action, step.authorDraft.output) : undefined;
    const src = parsed && typeof parsed !== 'string' ? draftDiagramSources(parsed.files)[Number(m[3])] : undefined;
    if (!src) { notFound(res); return; }
    await sendThemedDiagram(res, src, url);
  }

  engagedRouter(server, engine)('POST', '/api/work/jobs/:id/steps/:stepId/approve-draft', approveDraft);
  server.route('GET', '/api/work/jobs/:id/steps/:stepId/draft-diagram/:n.svg', draftDiagram);
}
