import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';

export interface RegisteredProject {
  cwd: string;       // absolute path
  addedAt: number;   // epoch ms
  // `<host>/<owner>/<repo>` from the origin remote; absent when the project has no origin.
  projectKey?: string;
}

// Normalizes a git remote URL (scp-style, ssh://, https://) to a lowercase `<host>/<path>` key.
export function projectKeyFromRemote(url: string): string | undefined {
  const trimmed = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  let host: string;
  let path: string;
  const scp = /^[\w.-]+@([^:/]+):(?!\/\/)(.+)$/.exec(trimmed);
  if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    let parsed: URL;
    try { parsed = new URL(trimmed); } catch { return undefined; }
    if (!['ssh:', 'https:', 'http:', 'git:'].includes(parsed.protocol)) return undefined;
    host = parsed.hostname;
    path = parsed.pathname.replace(/^\/+/, '');
  }
  if (!host || path.split('/').filter(Boolean).length < 2) return undefined;
  return `${host}/${path}`.toLowerCase();
}

// Paths are compared as exact strings, so `/x/` and `/x` must collapse to one spelling.
// A loop rather than /\/+$/: the path arrives over HTTP and that regex backtracks
// quadratically on a long run of slashes.
export function normalizeProjectPath(cwd: string): string {
  let end = cwd.length;
  while (end > 1 && cwd.charCodeAt(end - 1) === 0x2f) end--;
  return cwd.slice(0, end);
}

const INSERT_SQL = 'INSERT OR IGNORE INTO projects (cwd, added_at, project_key) VALUES (?, ?, ?)';

export class ProjectRegistry {
  private projects: RegisteredProject[];

  constructor(private readonly db: OutpostDb = openScratchDb()) {
    this.projects = db.all<{ cwd: string; added_at: number; project_key: string | null }>(
      'SELECT cwd, added_at, project_key FROM projects ORDER BY rowid',
    ).map((r) => ({ cwd: r.cwd, addedAt: r.added_at, ...(r.project_key !== null ? { projectKey: r.project_key } : {}) }));
    const backfill = this.projects.flatMap((p) => {
      if (p.projectKey) return [];
      const projectKey = originKey(p.cwd);
      return projectKey ? [{ p, projectKey }] : [];
    });
    if (!backfill.length) return;
    db.write((tx) => {
      for (const { p, projectKey } of backfill) tx.run('UPDATE projects SET project_key = ? WHERE cwd = ?', [projectKey, p.cwd]);
    });
    for (const { p, projectKey } of backfill) p.projectKey = projectKey;
  }

  list(): RegisteredProject[] {
    return [...this.projects];
  }

  // Returns true if newly added; false if cwd was already present (idempotent).
  add(rawCwd: string): boolean {
    const cwd = normalizeProjectPath(rawCwd);
    if (this.projects.some((p) => p.cwd === cwd)) return false;
    const projectKey = originKey(cwd);
    const project: RegisteredProject = { cwd, addedAt: Date.now(), ...(projectKey ? { projectKey } : {}) };
    this.db.write((tx) => tx.run(INSERT_SQL, [cwd, project.addedAt, projectKey ?? null]));
    this.projects.push(project);
    return true;
  }

  // Returns true if removed; false if cwd was not in the registry.
  remove(rawCwd: string): boolean {
    const cwd = normalizeProjectPath(rawCwd);
    if (!this.projects.some((p) => p.cwd === cwd)) return false;
    this.db.write((tx) => tx.run('DELETE FROM projects WHERE cwd = ?', [cwd]));
    this.projects = this.projects.filter((p) => p.cwd !== cwd);
    return true;
  }
}

export function projectsImport(runtimeDir: string): LegacyImport<RegisteredProject[]> {
  const path = join(runtimeDir, 'projects.json');
  return {
    store: 'projects',
    files: [path],
    parse: (raw) => {
      const parsed = JSON.parse(raw.get(path)!) as { projects?: RegisteredProject[] };
      const loaded = (Array.isArray(parsed?.projects) ? parsed.projects : []).filter(
        (p) => typeof p?.cwd === 'string' && typeof p?.addedAt === 'number');
      // Files written before paths were normalized can hold both `/x` and `/x/`.
      const byCwd = new Map<string, RegisteredProject>();
      for (const p of loaded) {
        const cwd = normalizeProjectPath(p.cwd);
        const kept = byCwd.get(cwd);
        if (!kept) {
          byCwd.set(cwd, { cwd, addedAt: p.addedAt, ...(typeof p.projectKey === 'string' ? { projectKey: p.projectKey } : {}) });
          continue;
        }
        kept.addedAt = Math.min(kept.addedAt, p.addedAt);
        if (typeof kept.projectKey !== 'string' && typeof p.projectKey === 'string') kept.projectKey = p.projectKey;
      }
      return [...byCwd.values()];
    },
    insert: (tx, projects) => {
      for (const p of projects) tx.run(INSERT_SQL, [p.cwd, p.addedAt, p.projectKey ?? null]);
    },
  };
}

function originKey(cwd: string): string | undefined {
  try {
    const url = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return projectKeyFromRemote(url);
  } catch {
    return undefined;
  }
}
