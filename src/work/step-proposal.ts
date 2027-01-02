import { planOverLimit } from '../steps/plan-size.js';
import type { Preapprovals, ProposedStep, Step } from './work-types.js';

// `value` absent leaves the step alone; an empty object clears it back to inheriting the job.
export function withUserPreapprovals(s: Step, value: Preapprovals | undefined): Step {
  if (s.type !== 'orchestrated' || value === undefined) return s;
  return { ...s, preapprovals: Object.keys(value).length ? value : undefined };
}

// A kept requester re-runs on its own artifacts, and a stale conflict would make it ask twice — which fails it.
export function withoutAdrConflict(s: Step): Step {
  if (s.type !== 'orchestrated' || !s.artifacts?.adrConflict) return s;
  const { adrConflict: _, ...artifacts } = s.artifacts;
  return { ...s, artifacts };
}

// A step that replanned over an oversized plan comes back with a narrower goal, and its old spec
// and plan describe the whole thing. Left in place, the re-run would skip to implementing them,
// and the size check would no longer stop it. One that replanned over an oversized diff drops
// its implementation and review too, or it would go straight back to reviewing the whole diff;
// the code stays in the worktree for the re-run to trim. Read before resetStep clears the request.
export function withoutOversizedPlan(s: Step): Step {
  if (s.type !== 'orchestrated' || !s.artifacts) return s;
  const built = !!s.artifacts.implementation;
  const oversizedDiff = built && /^\s*oversized:/i.test(s.replanRequest?.reason ?? '');
  if (!oversizedDiff && (built || !planOverLimit(s.artifacts.implPlan))) return s;
  const { spec: _s, implPlan: _p, ...rest } = s.artifacts;
  const artifacts = oversizedDiff
    ? Object.fromEntries(Object.entries(rest).filter(([k]) => !['implementation', 'review', 'reviewFixes'].includes(k)))
    : rest;
  return { ...s, artifacts, specApprovedAt: undefined, ...(oversizedDiff ? { reviewSeen: undefined } : {}) };
}

// Everything else on a step is daemon or user state; letting a plan seed it grants what nobody approved.
const PROPOSABLE: Record<Step['type'], readonly string[]> = {
  action: ['type', 'title', 'description', 'parallelGroup', 'workspace', 'goal', 'inputs', 'approach', 'risks', 'action', 'forwardOutput', 'delaySec'],
  orchestrated: ['type', 'title', 'description', 'parallelGroup', 'workspace', 'goal', 'inputs', 'approach', 'risks', 'controller', 'proposedPreapprovals', 'delaySec'],
};

export function proposableFields(p: ProposedStep): Record<string, unknown> {
  const src = p as unknown as Record<string, unknown>;
  return Object.fromEntries(PROPOSABLE[p.type].filter((k) => src[k] !== undefined).map((k) => [k, src[k]]));
}

export function stepToProposed(s: Step): ProposedStep {
  // Strip runtime fields, retain identity via keepId.
  const base = {
    type: s.type,
    title: s.title,
    description: s.description,
    parallelGroup: s.parallelGroup,
    workspace: s.workspace,
    keepId: s.id,
    ...(s.delaySec ? { delaySec: s.delaySec } : {}),
  } as Record<string, unknown>;
  switch (s.type) {
    case 'action':
      base.action = s.action;
      base.goal = s.goal;
      if (s.inputs !== undefined) base.inputs = s.inputs;
      if (s.forwardOutput !== undefined) base.forwardOutput = s.forwardOutput;
      break;
    case 'orchestrated':
      base.controller = s.controller;
      base.goal = s.goal;
      if (s.inputs !== undefined) base.inputs = s.inputs;
      break;
  }
  return base as unknown as ProposedStep;
}
