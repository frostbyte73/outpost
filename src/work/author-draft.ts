import { diagramRefusal, renderDiagram } from './plan-diagram.js';

export interface AuthorDraft { version: number; output: string; at: number }
export interface DraftFile { path: string; content: string }

export const CONVERSATIONAL_OUTPUT_REFUSAL =
  'This step is conversational: submit drafts with submit_step_draft and wait for the user to approve one. Do not call submit_step_output.';

// The click carries the version the user read; anything newer must be read before it can be approved.
export function approveVersionRefusal(current: AuthorDraft | undefined, version: number): string | undefined {
  if (!current) return 'no draft yet';
  if (version === current.version) return undefined;
  return version < current.version ? `draft v${current.version} is newer — review it first` : `no draft v${version}`;
}

// The PWA's markdown renderer's fence rule (FENCE_RE in src/pwa/markdown.js): a diagram's index
// is its place among the d2 blocks that renderer finds, so the two must find the same blocks.
const FENCE = /```([\w-]*)\n([\s\S]*?)```/g;

function pathAllowed(action: string, slug: string, path: string): boolean {
  const segs = path.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return false;
  if (path.startsWith(`docs/projects/${slug}/`)) return true;
  if (action !== 'arch.design') return false;
  return /^scripts\/fitness\/[\w.-]+\.sh$/.test(path) || path === '.github/workflows/fitness.yml';
}

export function parseAuthorDraft(action: string, output: unknown): { slug: string; files: DraftFile[] } | string {
  let parsed: unknown;
  try { parsed = typeof output === 'string' ? JSON.parse(output) : undefined; } catch { parsed = undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'output must be a JSON object string';
  const { slug, files } = parsed as { slug?: unknown; files?: unknown };
  if (typeof slug !== 'string' || !slug) return 'slug (string) required';
  const wellFormed = (f: unknown): f is DraftFile =>
    !!f && typeof f === 'object' && typeof (f as DraftFile).path === 'string' && typeof (f as DraftFile).content === 'string';
  if (!Array.isArray(files) || !files.every(wellFormed)) return 'files must be [{path, content}] strings';
  if (!files.length) return 'files must hold at least one file';
  for (const f of files) if (!pathAllowed(action, slug, f.path)) return `path not allowed for ${action}: ${f.path}`;
  return { slug, files };
}

function diagramBlocks(files: DraftFile[]): Array<{ path: string; src: string }> {
  const out: Array<{ path: string; src: string }> = [];
  for (const f of files) {
    if (!f.path.endsWith('.md')) continue;
    // The renderer strips these before it looks for fences, so they can't split or join one.
    const text = f.content.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x00/g, '');
    for (const m of text.matchAll(FENCE)) {
      if (m[1] === 'd2') out.push({ path: f.path, src: (m[2] ?? '').replace(/\n$/, '') });
    }
  }
  return out;
}

export function draftDiagramSources(files: DraftFile[]): string[] {
  return diagramBlocks(files).map((b) => b.src);
}

export async function draftDiagramRefusal(files: DraftFile[]): Promise<string | null> {
  const blocks = diagramBlocks(files);
  for (let i = 0; i < blocks.length; i++) {
    const { path, src } = blocks[i]!;
    let msg = diagramRefusal(src);
    if (!msg) {
      try { await renderDiagram(src, 0); } catch (e) {
        // No d2 binary means no diagrams on this host, not a bad draft.
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') msg = e instanceof Error ? e.message : String(e);
      }
    }
    if (msg) return `diagram ${i + 1} in ${path}: ${msg}`;
  }
  return null;
}
