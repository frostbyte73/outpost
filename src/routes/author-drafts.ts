import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from '../server.js';
import type { JobQueue } from '../work/work-queue.js';
import type { WorkEngine } from '../work/engine.js';
import { serializeJob } from '../work/job-liveness.js';
import { draftDiagramSources, parseAuthorDraft } from '../work/author-draft.js';
import { parseProjectOutput } from '../projects/project-draft.js';
import { engagedRouter, guardedApproval, readJsonObject, sendThemedDiagram } from './util.js';
import type { DecisionGuard } from '../decisions/drafts.js';
import type { ApproveResult } from '../steps/conversational.js';

export interface AuthorDraftRoutesDeps {
  jobQueue: JobQueue;
  engine: WorkEngine;
  decisionGuard?: DecisionGuard;
}

// A project draft's paths were checked against its action's writes when it was stored.
function draftFiles(action: string, output: string): Array<{ path: string; content: string }> | undefined {
  const project = parseProjectOutput(output);
  if (project) return project.files;
  const parsed = parseAuthorDraft(action, output);
  return typeof parsed === 'string' ? undefined : parsed.files;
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
    let result: ApproveResult = { ok: false, status: 409, reason: 'not approved' };
    const approve = () => (result = engine.approveAuthorDraft(jobId, stepId, body.version as number)).ok;
    if (!await guardedApproval(res, deps.decisionGuard, { kind: 'author_draft', jobId, stepId }, approve)) return;
    if (!result.ok) { res.statusCode = result.status; res.end(result.reason); return; }
    const job = serializeJob(jobQueue.get(jobId)!, (id) => engine.isSessionWorking(id), (j) => engine.launchStatusFor(j), undefined, (id) => engine.hasProjectSteps(id));
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job }));
  }

  async function draftDiagram(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '', 'http://internal');
    const m = url.pathname.match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/draft-diagram\/(\d+)\.svg$/);
    if (!m) { notFound(res); return; }
    const step = jobQueue.get(m[1]!)?.steps.find((s) => s.id === m[2]!);
    const files = step?.type === 'action' && step.authorDraft ? draftFiles(step.action, step.authorDraft.output) : undefined;
    const src = files ? draftDiagramSources(files)[Number(m[3])] : undefined;
    if (!src) { notFound(res); return; }
    await sendThemedDiagram(res, src, url);
  }

  engagedRouter(server, engine)('POST', '/api/work/jobs/:id/steps/:stepId/approve-draft', approveDraft);
  server.route('GET', '/api/work/jobs/:id/steps/:stepId/draft-diagram/:n.svg', draftDiagram);
}
