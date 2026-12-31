// Outpost's two primitives, on-disk and in-memory. See CLAUDE.md for the
// conceptual overview; this file is the canonical TS shape.

import type { ProjectModelSpec } from '../projects/project-draft.js';
import type { RuntimeId } from '../runtime/types.js';

export type ActionCategory = 'read' | 'write' | 'code' | 'meta' | 'design' | 'arch' | 'project';
export type SideEffects = 'none' | 'gated-write' | 'worktree-edit' | 'external-write';
export type ActionRunner = 'claude' | 'builtin';
// 'step-orchestrator' marks a controller: an action that owns an orchestrated step
// end to end, deciding its own next move each turn instead of running once.
export type ActionKind = 'action' | 'step-orchestrator';

// The frontmatter block of an action's SKILL.md. `name` is "<category>.<rest>"
// and must match the dir path: actions/<category>/<rest>/SKILL.md.
export interface ActionFrontmatter {
  name: string;
  description: string;
  outpost: {
    kind: ActionKind;
    category: ActionCategory;
    side_effects: SideEffects;
    // 'claude' spawns a session; 'builtin' is daemon-implemented (body is docs only).
    runner: ActionRunner;
    // Inherited permission groups (read/pull/edit/push); core is implicit for claude-runners.
    permissions?: string[];
    // May meta.orchestrate emit this as a job step? Defaults true. False marks an action only
    // ever reached some other way — a controller round, a UI button, a schedule — so it stays
    // out of the orchestrator's catalog instead of competing with the actions it can plan.
    plannable?: boolean;
    // Holds the step open as a live conversation with the user; it resolves only on their Approve.
    conversational?: boolean;
    // Sends its drafts as a decision sequence: decisions[] on every draft-carrying submit.
    decision?: 'sequence';
    // A project planning action: edits docs/projects/<slug>/map.json through ops and writes only
    // the paths `writes` allows (docs/design/project-planning.md D5). Parsed from `project_model`
    // and `writes` in the frontmatter.
    projectModel?: ProjectModelSpec;
    // step-orchestrator only: the sub-actions this controller may rebind to or dispatch. Its
    // decision turns see exactly these plus itself. Omitted means the whole catalog.
    roster?: string[];
    // The harness a session for this action runs on; unset defers to the job's, then Claude.
    runtime?: RuntimeId;
    timeout_sec?: number;
    retries?: number;
  };
}

export interface ActionAllowlist {
  alwaysAllow: string[];
  alwaysAllowBashPatterns: string[];
  alwaysAllowMcpPatterns: string[];
  alwaysAllowPathPatterns: string[];
}

export interface PermissionGroup extends ActionAllowlist {
  description?: string;
}

export type PermissionGroupMap = Record<string, PermissionGroup>;

export interface ActionDef {
  name: string;
  dir: string;
  frontmatter: ActionFrontmatter;
  body: string;
  inputSchema: unknown;
  outputSchema: unknown;
  allowlist: ActionAllowlist;
  // The subset of `allowlist` that came from a gated group — calls matching these run
  // only when pinned by an approved WriteDraft. See GATED_GROUPS in registry.ts.
  gated: ActionAllowlist;
}

// A plan node. The orchestrator emits a PlanStep[] and it persists on
// JobRecord.plan once approved.
export interface PlanStep {
  id: string;
  action: string;
  inputs: Record<string, InputRef>;
  parallel_group?: number;
  optional?: boolean;
  notes?: string;
}

// How a step's input slot is wired. Either a literal value, or a dotted path
// into a prior step's output (the plan editor validates against that step's
// outputSchema to catch type mismatches before the job runs).
export type InputRef =
  | { literal: unknown }
  | { from: string; path: string; default?: unknown };
