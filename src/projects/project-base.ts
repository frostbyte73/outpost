import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { JobRecord, Step } from '../work/work-types.js';
import { folderPrefix, parseProjectOutput, type Folder } from './project-draft.js';

const execFileP = promisify(execFile);
const MAX_FILE = 1_000_000;

// The newest approved copy of a project folder (docs/design/project-planning.md D5): the folder on the
// fresh base, overlaid by every earlier step's output in plan order. A chain of planning steps runs
// before anything is committed, so the checkout alone is stale.

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileP('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

async function baseRef(cwd: string, ref: string | undefined): Promise<string | undefined> {
  for (const candidate of [ref, 'origin/HEAD', 'HEAD']) {
    if (!candidate) continue;
    const sha = await git(cwd, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]);
    if (sha?.trim()) return sha.trim();
  }
  return undefined;
}

export async function refResolves(cwd: string, ref: string): Promise<boolean> {
  return !!(await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]))?.trim();
}

/** `ref` when given, else origin's default branch — only if it resolves. Undefined rather than a local
 *  HEAD that may be unpulled: a caller comparing against the base must treat it as unknown. */
export async function remoteBaseRef(repoCwd: string, ref: string | undefined): Promise<string | undefined> {
  if (ref) return (await refResolves(repoCwd, ref)) ? ref : undefined;
  if (await refResolves(repoCwd, 'origin/HEAD')) return 'origin/HEAD';
  // A clone without refs/remotes/origin/HEAD (git init + remote add): ask origin which branch it serves.
  const head = (await git(repoCwd, ['remote', 'show', 'origin']))?.match(/HEAD branch: (\S+)/)?.[1];
  if (!head || head === '(unknown)') return undefined;
  return (await refResolves(repoCwd, `origin/${head}`)) ? `origin/${head}` : undefined;
}

/** The folder's files at the repo's base ref, keyed by folder-relative path. */
export async function readFolderAtBase(repoCwd: string, ref: string | undefined, slug: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const sha = await baseRef(repoCwd, ref);
  if (!sha) return out;
  const prefix = folderPrefix(slug);
  const listing = await git(repoCwd, ['ls-tree', '-r', '-z', '--long', sha, '--', prefix]);
  if (!listing) return out;
  for (const entry of listing.split('\0')) {
    // <mode> <type> <object> <size>\t<path>
    const m = entry.match(/^\d+ blob [0-9a-f]+\s+(\d+)\t(.+)$/);
    if (!m || Number(m[1]) > MAX_FILE) continue;
    const content = await git(repoCwd, ['show', `${sha}:${m[2]}`]);
    if (content !== undefined) out.set(m[2]!.slice(prefix.length), content);
  }
  return out;
}

/** Lays each earlier step's folder files over the base, later steps winning, as the landing step will. */
export function overlayEarlierOutputs(base: Folder, job: JobRecord, selfId: string, slug: string): Map<string, string> {
  const folder = new Map(base);
  const prefix = folderPrefix(slug);
  for (const st of job.steps) {
    if (st.id === selfId) break;
    const output = earlierOutput(st);
    const parsed = parseProjectOutput(output);
    if (!parsed || parsed.slug !== slug) continue;
    for (const f of parsed.files) if (f.path.startsWith(prefix)) folder.set(f.path.slice(prefix.length), f.content);
  }
  return folder;
}

/** What a step's draft stands on, keyed inside the folder: the base at its workspace's ref, overlaid by earlier steps. */
export async function stepFolderBase(job: JobRecord, step: Step, slug: string): Promise<Map<string, string>> {
  const ws = step.workspace;
  const atBase = ws && ws.kind !== 'none' ? await readFolderAtBase(ws.repoCwd, ws.kind === 'readonly' ? ws.ref : undefined, slug) : new Map<string, string>();
  return overlayEarlierOutputs(atBase, job, step.id, slug);
}

function earlierOutput(st: Step): string | undefined {
  if (st.type !== 'action' || st.state !== 'resolved') return undefined;
  return st.output;
}

const ENTITY_PATH = /^(screens\/|interfaces\/|mockups\/(?!_tokens\.css$)|DESIGN\.md$|tokens\.json$)/;

/** Entity files earlier steps approved and a landing step has since merged, folder-relative, latest wins.
 *  Output that no landing has carried yet is not on the base either, so it is no change to compare. An
 *  acceptance run writes only verdicts, so its output never counts as a change to the design. */
export function approvedEntityFiles(job: JobRecord, selfId: string, slug: string): Map<string, string> {
  const out = new Map<string, string>();
  const prefix = folderPrefix(slug);
  let landed = -1;
  for (let i = 0; i < job.steps.length && job.steps[i]!.id !== selfId; i++) {
    const st = job.steps[i]!;
    if (st.type === 'orchestrated' && st.state === 'resolved') landed = i;
  }
  for (const st of landed < 0 ? [] : job.steps.slice(0, landed)) {
    if (st.type === 'action' && st.action === 'project.accept-milestone') continue;
    const parsed = parseProjectOutput(earlierOutput(st));
    if (!parsed || parsed.slug !== slug) continue;
    for (const f of parsed.files) {
      if (!f.path.startsWith(prefix)) continue;
      const rel = f.path.slice(prefix.length);
      if (ENTITY_PATH.test(rel)) out.set(rel, f.content);
    }
  }
  return out;
}

/** Brings origin up to date so the base the triggers compare against is fresh; false when it can't. */
export async function fetchBase(repoCwd: string): Promise<boolean> {
  return (await git(repoCwd, ['fetch', 'origin', '--quiet'])) !== undefined;
}
