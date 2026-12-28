import { lstatSync, readlinkSync, realpathSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { WorktreeRecord } from '../git/worktree-manager.js';
import type { SessionStore } from '../session/session-store.js';

// A refusal the route sends as-is: its status and message.
export class FileError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) {
    super(message);
  }
}

// What a session may read; every entry is a realpath. Relative paths resolve against `cwd`, the session's own dir root.
export interface Roots {
  cwd: string | undefined;
  dirs: string[];
  files: Set<string>;
}

export interface RootsDeps {
  sessionStore: Pick<SessionStore, 'readItems' | 'findSession' | 'sessionCwd'>;
  worktreeRecordFor(id: string): WorktreeRecord | undefined;
  runtimeDir: string;
}

const FILE_TOOLS = new Set(['file_read', 'notebook_read', 'file_write', 'file_edit', 'file_multi_edit', 'notebook_edit']);

// Undefined for an unknown session. Only completed calls in the session's own transcript count.
export function sessionRoots(deps: RootsDeps, id: string): Roots | undefined {
  const rec = deps.worktreeRecordFor(id);
  const live = rec && !rec.archivedAt && rec.worktreePath ? rec : undefined;
  const loc = deps.sessionStore.findSession(id);
  if (!live && !loc) return undefined;
  const worktree = realOrUndefined(live?.worktreePath);
  const project = realOrUndefined(live?.projectCwd);
  // An archived worktree's transcript moves under its project, so its cwd would hand the project root back
  const ownCwd = rec?.worktreePath ? worktree : realOrUndefined(deps.sessionStore.sessionCwd(id));
  const candidates = rec?.worktreePath ? [worktree, project] : [ownCwd];
  // A session started in ~ or ~/.outpost (or above) would otherwise be handed its secrets and every other worktree
  const guarded = [homedir(), deps.runtimeDir].map(realOrUndefined).filter((g): g is string => !!g);
  const covers = (d: string) => guarded.some((g) => g === d || g.startsWith(d.endsWith(sep) ? d : d + sep));
  const dirs = [...new Set(candidates.filter((d): d is string => !!d && !covers(d)))];
  const cwd = dirs.find((d) => d === ownCwd);

  const files = new Set<string>();
  // forHandoff makes Claude items carry their real result status; otherwise every call reads 'completed'
  for (const item of deps.sessionStore.readItems(id, undefined, true)) {
    if (item.type !== 'tool_call' || item.status !== 'completed' || !FILE_TOOLS.has(item.tool)) continue;
    // A relative path's base is whatever cwd the call ran in, which the transcript doesn't record
    for (const p of itemPaths(item.input)) {
      if (!isAbsolute(p)) continue;
      const key = eventFile(p);
      if (key) files.add(key);
    }
  }
  return { cwd, dirs, files };
}

// Structured paths only: a tool's own path field, or each file of a Codex apply_patch.
function itemPaths(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const i = input as { file_path?: unknown; notebook_path?: unknown; path?: unknown; changes?: unknown };
  const out: unknown[] = [i.file_path ?? i.notebook_path ?? i.path];
  if (Array.isArray(i.changes)) {
    for (const c of i.changes as { path?: unknown; kind?: { move_path?: unknown } }[]) out.push(c?.path, c?.kind?.move_path);
  }
  return out.filter((p): p is string => typeof p === 'string' && p !== '');
}

const MAX_HOPS = 40;

// A touched path, keyed from the same lstats that check it for symlinks the session could have made (any not owned by root)
function eventFile(abs: string): string | undefined {
  const pending = abs.split(sep).filter(Boolean);
  let key: string = sep;
  let last: Stats | undefined;
  let hops = 0;
  try {
    while (pending.length > 0) {
      const candidate = join(key, pending.shift()!);
      const st = lstatSync(candidate);
      if (!st.isSymbolicLink()) {
        key = candidate;
        last = st;
        continue;
      }
      if (st.uid !== 0 || pending.length === 0 || ++hops > MAX_HOPS) return undefined;
      // One hop at a time: a root-owned link's target can still run through links the session made
      pending.unshift(...resolve(key, readlinkSync(candidate)).split(sep).filter(Boolean));
      key = sep;
    }
    const real = realOrUndefined(key);
    if (!real || !last) return undefined;
    // Same file, not just a matching string: the realpath's spelling can differ (case, Unicode form), and the path can move after the walk
    const now = statSync(real);
    return now.dev === last.dev && now.ino === last.ino ? real : undefined;
  } catch {
    return undefined;
  }
}

// Undefined for a relative path when the session has no dir root to resolve it against.
export function resolvePath(cwd: string | undefined, p: string): string | undefined {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  if (isAbsolute(p)) return p;
  return cwd ? resolve(cwd, p) : undefined;
}

// `requested` is the path as the client sent it, for the error copy.
export function checkPath(roots: Roots, requested: string, abs: string): { real: string; stat: Stats } {
  const missing = () => new FileError(404, `There's no file at ${requested}`);
  const real = realOrUndefined(abs);
  if (!real) throw missing();
  if (!insideRoots(roots, real)) throw new FileError(403, `${requested} is outside what this session may read.`);
  try {
    return { real, stat: statSync(real) };
  } catch {
    throw missing();
  }
}

export function insideRoots(roots: Roots, real: string): boolean {
  return roots.dirs.some((d) => real === d || real.startsWith(d + sep)) || roots.files.has(real);
}

// .native: the JS realpath keeps the input's case on a case-insensitive volume, so string compares could miss
function realOrUndefined(p: string | undefined): string | undefined {
  if (!p) return undefined;
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}
