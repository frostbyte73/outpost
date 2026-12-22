import { homedir } from 'node:os';
import { normalizeProjectPath, type ProjectRegistry } from '../storage/project-registry.js';
import type { WorktreeManager } from './worktree-manager.js';

// Shared gate for any operation that shells out or spawns a session against a caller-supplied
// path (schedules, /api/files, ...): true only if `cwd` is a path the daemon already knows
// about — a registered project or a tracked worktree (current or archived project dir).
// Both sides are normalized: the registry stores `/x`, but a schedule or worktree record may
// still hold `/x/`, which names the same folder.
export function isKnownCwd(cwd: string, projectRegistry: ProjectRegistry, worktreeManager: WorktreeManager): boolean {
  const target = normalizeProjectPath(cwd);
  if (projectRegistry.list().some((p) => p.cwd === target)) return true;
  for (const rec of worktreeManager.list()) {
    if (normalizeProjectPath(rec.worktreePath) === target || normalizeProjectPath(rec.projectCwd) === target) return true;
  }
  return false;
}

// Same gate as isKnownCwd, but also admits the user's home directory — the default cwd
// meta.build-schedule recommends for a directly-executed script (which never gets worktreed,
// so it doesn't need to resolve to a project/worktree). Both the /test preflight and the real
// inline-run guard share this so the two can't drift and pass-then-fail a home-cwd script.
export function homeOrKnownCwd(cwd: string, projectRegistry: ProjectRegistry, worktreeManager: WorktreeManager): boolean {
  return normalizeProjectPath(cwd) === normalizeProjectPath(homedir()) || isKnownCwd(cwd, projectRegistry, worktreeManager);
}
