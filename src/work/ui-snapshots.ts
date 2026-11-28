import { snapshotRef, snapshotWorktree } from '../git/worktree-snapshot.js';
import type { OrchestratedStep, UiSnapshot } from './work-types.js';

// The cells of the `ui:matrix` manifest a round reported, so a gate can cite them later.
function parseShots(uiMatrix: string | undefined): UiSnapshot['shots'] {
  try {
    const cells = (JSON.parse(uiMatrix ?? '') as { cells?: unknown }).cells;
    if (!Array.isArray(cells)) return [];
    return cells
      .filter((c): c is { id: string; shot?: unknown } => typeof c?.id === 'string')
      .map((c) => ({ cell: c.id, ...(typeof c.shot === 'string' ? { shot: c.shot } : {}) }));
  } catch {
    return [];
  }
}

export async function takeUiSnapshot(cwd: string, step: OrchestratedStep, uiMatrix: string | undefined, now: number): Promise<UiSnapshot> {
  const id = `s${(step.uiSnapshots?.length ?? 0) + 1}`;
  const { commit, tree } = await snapshotWorktree(cwd, snapshotRef(step.id, id));
  return { id, commit, tree, takenAt: now, shots: parseShots(uiMatrix) };
}
