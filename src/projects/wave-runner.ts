import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { JobRecord, ProposedStep, Step } from '../work/work-types.js';
import { fetchBase, readFolderAtBase } from './project-base.js';
import { buildWave } from './wave.js';

const execFileP = promisify(execFile);

/** The slug of a merged project landing still owed its review, else undefined. */
export function projectLandingSlug(s: Step): string | undefined {
  if (s.type !== 'orchestrated' || s.state !== 'resolved' || s.reviewed || s.cancelled) return undefined;
  const slug = s.inputs?.projectLanding;
  return typeof slug === 'string' && slug ? slug : undefined;
}

export interface WaveHost {
  job(): JobRecord | undefined;
  /** Appends the whole wave and marks the landing reviewed in one write; throws without writing anything. */
  appendSteps(steps: ProposedStep[]): void;
  /** The ordinary step-review, for a wave that can't be built. */
  fallback(): void;
  /** Drops the hold without appending or reviewing: the job left `executing` during the fetch. */
  release(): void;
}

/** Runs with the landing already held as `reviewingStepId`; the host clears it on both outcomes. */
export async function appendProjectWave(host: WaveHost, landingId: string): Promise<void> {
  try {
    const landing = host.job()?.steps.find((s) => s.id === landingId);
    const slug = landing && projectLandingSlug(landing);
    if (!slug || landing.workspace.kind === 'none') throw new Error('not a project landing');
    // An `approved` landing resolves before its PR merges; the base would still hold the wave it just finished.
    if (landing.type !== 'orchestrated' || (landing.pr?.prUrl && landing.pr.prState !== 'merged')) throw new Error('landing not merged');
    const repoCwd = landing.workspace.repoCwd;
    if (!(await fetchBase(repoCwd))) throw new Error('fetch failed');
    // Pinned to the remote branch: readFolderAtBase would otherwise fall back to an unpulled local HEAD.
    const ref = `origin/${landing.baseBranch ?? 'HEAD'}`;
    if (!(await resolves(repoCwd, ref))) throw new Error(`${ref} does not resolve`);
    const folder = await readFolderAtBase(repoCwd, ref, slug);
    const wave = buildWave({ slug, repoCwd, repoName: await repoName(repoCwd), folder });
    if (!wave.ok) throw new Error(wave.reason);
    const milestone = waveMilestone(wave.steps);
    if (!milestone || plansMilestone(host.job()?.steps ?? [], milestone)) throw new Error(`the plan already builds ${milestone}`);
    if (!held(host, landingId)) return;
    host.appendSteps(wave.steps);
  } catch (e) {
    if (!held(host, landingId)) return;
    console.error(`[work] project wave after ${landingId}: ${(e as Error).message}; falling back to step-review`);
    host.fallback();
  }
}

function waveMilestone(steps: ProposedStep[]): string | undefined {
  const accept = steps.find((s) => s.type === 'action' && s.action === 'project.accept-milestone');
  const m = accept?.inputs?.milestone;
  return typeof m === 'string' ? m : undefined;
}

// Keyed on the accept step: meta.job's inputs are schema-closed, and its title is free-form.
function plansMilestone(steps: Step[], milestone: string): boolean {
  return steps.some((s) => !s.cancelled && s.type === 'action' && s.action === 'project.accept-milestone' && s.inputs?.milestone === milestone);
}

// Still ours to finish, and the job still running: a job marked done or abandoned mid-fetch gets neither a wave nor a review.
function held(host: WaveHost, landingId: string): boolean {
  const job = host.job();
  if (job?.reviewingStepId !== landingId) return false;
  if (job.state === 'executing') return true;
  host.release();
  return false;
}

async function resolves(repoCwd: string, ref: string): Promise<boolean> {
  try {
    await execFileP('git', ['-C', repoCwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function repoName(repoCwd: string): Promise<string> {
  try {
    const { stdout } = await execFileP('git', ['-C', repoCwd, 'remote', 'get-url', 'origin']);
    const m = stdout.trim().match(/^(?:[\w.-]+@[\w.-]+:|[a-z+]+:\/\/[^/]+\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
    if (m) return `${m[1]}/${m[2]}`;
  } catch { /* no origin: the directory name is the best we have */ }
  return basename(repoCwd);
}
