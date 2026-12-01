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

const D2_FENCE = /^```d2[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;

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
    for (const m of f.content.matchAll(D2_FENCE)) out.push({ path: f.path, src: (m[1] ?? '').replace(/\r?\n$/, '') });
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
