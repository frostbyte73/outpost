import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PrComment } from '../../work/work-types.js';
import type { BenchCase, CasesFile, DroppedCase } from './types.js';

export interface DevinBug {
  devinId: string;
  title: string;
  file: string;
  startLine?: number;
  endLine?: number;
  body: string;
  linkedShas: string[];
}

export interface CaseGit {
  hasCommit(repoPath: string, sha: string): Promise<boolean>;
  fetchPrHead(repoPath: string, prNumber: number): Promise<void>;
  lastCommitBefore(repoPath: string, ref: string, iso: string): Promise<string | undefined>;
  mergeBase(repoPath: string, a: string, b: string): Promise<string | undefined>;
  // `owner/repo` of the clone's origin, or undefined when it has none.
  remoteRepo(repoPath: string): Promise<string | undefined>;
}

const META = /<!--\s*devin-review-comment\s*(\{.*?\})\s*-->/s;
const REFUTATION = /\b(incorrect|not a bug|false positive|not an issue|won'?t fix)\b/i;

function cleanBody(text: string): string {
  return text
    .replace(/<!--.*?-->/gs, '')
    .replace(/<picture>.*?<\/picture>/gs, '')
    .replace(/<img[^>]*>/g, '')
    .replace(/<summary>.*?<\/summary>/gs, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseDevinBug(c: PrComment): DevinBug | undefined {
  if (!c.author.startsWith('devin')) return undefined;
  const m = c.body.match(META);
  if (!m) return undefined;
  let meta: { id?: string; file_path?: string; start_line?: number; end_line?: number };
  try { meta = JSON.parse(m[1]!); } catch { return undefined; }
  if (!meta.id?.startsWith('BUG') || !meta.file_path) return undefined;
  const rest = c.body.slice(m.index! + m[0].length);
  const title = rest.match(/\*\*(.+?)\*\*/)?.[1]?.trim();
  if (!title) return undefined;
  const afterTitle = rest.slice(rest.indexOf(`**${title}**`) + title.length + 4);
  const linkedShas = [...new Set([...c.body.matchAll(/github\.com\/[^/]+\/[^/]+\/blob\/([0-9a-f]{40})\//g)].map((x) => x[1]!))];
  return {
    devinId: meta.id,
    title,
    file: meta.file_path,
    ...(meta.start_line !== undefined ? { startLine: meta.start_line } : {}),
    ...(meta.end_line !== undefined ? { endLine: meta.end_line } : {}),
    body: cleanBody(afterTitle),
    linkedShas,
  };
}

// The matched rejection phrase when a later comment on the bug's line refutes it.
export function isRefuted(bug: { file: string; startLine?: number; endLine?: number }, later: PrComment[]): string | undefined {
  const lo = bug.startLine;
  const hi = bug.endLine ?? bug.startLine;
  for (const c of later) {
    if (c.file !== bug.file) continue;
    if (lo != null && c.line != null && (c.line < lo || c.line > hi!)) continue;
    const m = c.body.match(REFUTATION);
    if (m) return m[1]!.toLowerCase();
  }
  return undefined;
}

const normTitle = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

export function dedupe(cases: BenchCase[]): { kept: BenchCase[]; dropped: DroppedCase[] } {
  const byKey = new Map<string, BenchCase>();
  const dropped: DroppedCase[] = [];
  for (const c of [...cases].sort((a, b) => a.createdAt - b.createdAt)) {
    const key = `${c.prUrl}\n${c.bug.file}\n${normTitle(c.bug.title)}`;
    const first = byKey.get(key);
    if (first) dropped.push({ id: c.id, prUrl: c.prUrl, reason: `duplicate of ${first.id}` });
    else byKey.set(key, c);
  }
  return { kept: [...byKey.values()], dropped };
}

interface JobStep {
  goal?: string;
  baseBranch?: string;
  workspace?: { repoCwd?: string };
  artifacts?: { spec?: string; implPlan?: string };
  pr?: { prUrl?: string; comments?: PrComment[] };
}

export interface CollectOpts {
  jobsDir: string;
  git: CaseGit;
  livekitHome: string;
  existing?: CasesFile;
  exists?: (path: string) => boolean;
}

// Turns every unrefuted Devin bug in the job files into a case pinned to the commit Devin reviewed.
export async function collectCases(opts: CollectOpts): Promise<CasesFile> {
  const exists = opts.exists ?? existsSync;
  const existing = new Map((opts.existing?.cases ?? []).map((c) => [c.id, c]));
  const fresh: BenchCase[] = [];
  const dropped: DroppedCase[] = [];
  const seen = new Set<string>();

  // One PR shows up under several jobs, each holding a snapshot of its comments taken at a different time.
  const steps: Array<{ step: JobStep; prUrl: string }> = [];
  const commentsByPr = new Map<string, Map<string, PrComment>>();
  for (const file of readdirSync(opts.jobsDir).filter((f) => f.endsWith('.json'))) {
    let job: { steps?: JobStep[] };
    try { job = JSON.parse(readFileSync(join(opts.jobsDir, file), 'utf8')); } catch { continue; }
    for (const step of job.steps ?? []) {
      const prUrl = step.pr?.prUrl;
      if (!prUrl) continue;
      steps.push({ step, prUrl });
      const merged = commentsByPr.get(prUrl) ?? new Map<string, PrComment>();
      for (const c of step.pr?.comments ?? []) merged.set(c.id, c);
      commentsByPr.set(prUrl, merged);
    }
  }

  for (const { step, prUrl } of steps) {
    const comments = [...commentsByPr.get(prUrl)!.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const c of comments) {
      const bug = parseDevinBug(c);
      if (!bug || seen.has(bug.devinId)) continue;
      seen.add(bug.devinId);
      const kept = existing.get(bug.devinId);
      if (kept) { fresh.push(kept); continue; }
      const later = comments.filter((o) => o.createdAt > c.createdAt && o.id !== c.id);
      const built = await buildCase(bug, c.createdAt, later, step, prUrl, opts, exists);
      if ('reason' in built) dropped.push({ id: bug.devinId, prUrl, reason: built.reason });
      else fresh.push(built);
    }
  }
  for (const c of existing.values()) if (!seen.has(c.id)) fresh.push(c);
  const { kept, dropped: dupes } = dedupe(fresh);
  return { cases: kept, dropped: [...dropped, ...dupes] };
}

async function buildCase(
  bug: DevinBug, createdAt: number, later: PrComment[], step: JobStep, prUrl: string, opts: CollectOpts, exists: (p: string) => boolean,
): Promise<BenchCase | { reason: string }> {
  const refuted = isRefuted(bug, later);
  if (refuted) return { reason: `refuted: ${refuted}` };
  const pr = prUrl.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!pr) return { reason: 'unrecognized PR url' };
  const [, owner, repo, num] = pr;
  const repoPath = await resolveRepoPath(step.workspace?.repoCwd, `${owner}/${repo}`, join(opts.livekitHome, repo!), opts.git, exists);
  if (!repoPath) return { reason: 'no local clone' };

  let headSha: string | { reason: string };
  try {
    headSha = await pinHead(bug, createdAt, repoPath, Number(num), opts.git);
  } catch (e) {
    return { reason: `fetch failed: ${(e as Error).message.split('\n')[0]}` };
  }
  if (typeof headSha !== 'string') return headSha;

  let baseRef = step.baseBranch ?? 'main';
  let baseSha = await opts.git.mergeBase(repoPath, `origin/${baseRef}`, headSha);
  if (!baseSha && !step.baseBranch) {
    baseRef = 'master';
    baseSha = await opts.git.mergeBase(repoPath, 'origin/master', headSha);
  }
  if (!baseSha) return { reason: `no merge-base with origin/${step.baseBranch ?? 'main'}` };
  // A rebased PR pins to a base commit, and a merged one's head is its own merge-base: no diff to review.
  if (baseSha === headSha) return { reason: `empty diff (head is already in origin/${baseRef})` };
  return {
    id: bug.devinId, repo: repo!, repoPath, prUrl, baseRef, baseSha, headSha, createdAt,
    bug: { title: bug.title, file: bug.file, startLine: bug.startLine, endLine: bug.endLine, body: bug.body },
    context: { goal: step.goal, spec: step.artifacts?.spec, implPlan: step.artifacts?.implPlan },
  };
}

async function resolveRepoPath(
  repoCwd: string | undefined, ownerRepo: string, fallback: string, git: CaseGit, exists: (p: string) => boolean,
): Promise<string | undefined> {
  if (repoCwd && exists(repoCwd) && (await git.remoteRepo(repoCwd)) === ownerRepo) return repoCwd;
  return exists(fallback) ? fallback : undefined;
}

async function pinHead(bug: DevinBug, createdAt: number, repoPath: string, prNumber: number, git: CaseGit): Promise<string | { reason: string }> {
  for (const sha of bug.linkedShas) if (await git.hasCommit(repoPath, sha)) return sha;
  await git.fetchPrHead(repoPath, prNumber);
  if (bug.linkedShas.length) {
    for (const sha of bug.linkedShas) if (await git.hasCommit(repoPath, sha)) return sha;
    return { reason: `commit ${bug.linkedShas[0]} not in local clone` };
  }
  const sha = await git.lastCommitBefore(repoPath, 'FETCH_HEAD', new Date(createdAt).toISOString());
  return sha ?? { reason: 'no PR commit before comment' };
}

const exec = promisify(execFile);
const gitOut = async (repo: string, args: string[]): Promise<string | undefined> => {
  try { return (await exec('git', ['-C', repo, ...args])).stdout.trim() || undefined; } catch { return undefined; }
};

export const realCaseGit: CaseGit = {
  hasCommit: async (repo, sha) => (await gitOut(repo, ['cat-file', '-t', sha])) === 'commit',
  fetchPrHead: async (repo, n) => { await exec('git', ['-C', repo, 'fetch', '--no-tags', 'origin', `pull/${n}/head`]); },
  lastCommitBefore: (repo, ref, iso) => gitOut(repo, ['rev-list', '-1', `--before=${iso}`, ref]),
  mergeBase: (repo, a, b) => gitOut(repo, ['merge-base', a, b]),
  remoteRepo: async (repo) => (await gitOut(repo, ['remote', 'get-url', 'origin']))?.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1],
};
