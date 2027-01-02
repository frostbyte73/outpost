import type { NextMove, OrchestratedStep } from '../work/work-types.js';
import { workspaceError } from '../work/workspace.js';
import { GATED_PREAPPROVALS, reviewClears, type EffectivePreapprovals } from '../work/preapprovals.js';
import { UX_REVIEW, uxLensOn } from './ux-lens.js';
import { VISUAL_REVIEW, visualLensOn, visualLoop } from './visual-loop.js';
import { diffOverLimit, PLAN_MAX_FILES, PLAN_MAX_LINES, planOverLimit, planSize, type Size } from './plan-size.js';
import { REVIEW_DIFF, reviewStall } from './review-convergence.js';

// Counts UNPRODUCTIVE self-rounds in a row — ones that neither moved `phase` nor changed the
// content of any artifact (see isProductive in orchestrated-runner). A productive round is
// allowed however high the counter stands, and resets it: this caps spinning, not working.
export const MAX_CONSECUTIVE_SELF_ROUNDS = 3;
export const MAX_DISPATCH_ATTEMPTS = 2;
// The one round allowed to `resolve` a step whose recorded PR is still open. It re-reads the PR
// from GitHub and only resolves on a confirmed merge, so it holds a fact `step.pr` does not:
// nothing but the pr-watcher writes `prState`, and it has not swept in the seconds between the
// merge landing and this submit. Named here rather than inferred from side_effects because
// `code.fix-ci` is external-write too, and a resolve from a fix-ci round is exactly the bug.
export const MERGE_ACTION = 'code.merge-pr';

export type SideEffects = 'none' | 'gated-write' | 'worktree-edit' | 'external-write';

// Narrow lookup instead of the full ActionRegistry: keeps this module pure and
// testable without constructing a registry.
export interface ActionInfo {
  sideEffects(action: string): SideEffects | undefined;
  // A self-round runs on the controller's own session, so its runtime is the one that must enforce the action.
  runtimeRefusal?(action: string, via: 'self-round' | 'dispatch'): string | undefined;
}

export type PolicyVerdict =
  | { kind: 'allow'; move: NextMove }
  | { kind: 'reject'; reason: string };

// The URL of a PR this step is on the hook for landing and hasn't, or undefined if resolving is
// legitimate. `writable` is what separates owning the PR from reviewing one: a controller holding
// the branch is expected to merge it, while `code.orchestrate-review` works readonly against
// somebody else's PR and settles on a verdict it could never merge — guarding that would strand
// every review step. A step with no `prUrl` never opened one and is free to resolve.
function unmergedOwnPr(step: OrchestratedStep, pre: EffectivePreapprovals): string | undefined {
  if (step.workspace?.kind !== 'writable') return undefined;
  if (step.boundAction === MERGE_ACTION) return undefined;
  if (pre.landing === 'approved' && reviewClears(step.pr?.reviewState, pre.requireApproval) && step.pr?.ciState === 'success') return undefined;
  const pr = step.pr;
  if (!pr?.prUrl || pr.prState === 'merged' || pr.prState === undefined) return undefined;
  return pr.prUrl;
}

// Leading-anchored for the same reason the `push` group's rules are: a call that isn't reaches
// `allows()` and denies there anyway, so there is no second spelling to chase.
const PR_CREATE_RE = /^gh\s+pr\s+create(\s|$)/;
// The same write through the REST API — `POST /repos/{owner}/{repo}/pulls`, by `gh api` or by
// curl — which is how row 8 opens a PR where `gh` isn't installed. No method check: a draft is
// a write by construction, and a GET of that endpoint never reaches one.
const PULLS_ENDPOINT_RE = /^(?:curl|gh\s+api)\s[\s\S]*?(?:^|[\s"'/])repos\/[^/\s"']+\/[^/\s"']+\/pulls\/?(?:\?[^\s"']*)?["']?(?:\s|$)/;
const opensPr = (bash: string) => PR_CREATE_RE.test(bash) || PULLS_ENDPOINT_RE.test(bash);

// The PR a drafted `gh pr create` (or its REST spelling) would duplicate, or undefined if opening one is legitimate.
// Row 8 of `code.orchestrate-pr` is the only row that opens a PR and `pr.prUrl` is its falsifier,
// but a controller that re-walks the ladder from its memo rather than from the envelope takes the
// row anyway — the observed case drafted against a PR whose recorded `headRefOid` already matched
// its own HEAD, on a turn woken by a delivery reading "PR open". Same argument as unmergedOwnPr:
// the ladder row is prose, and prose did not hold. A `closed` PR is left alone — that one is row
// 10's `fail`, not this guard's call.
export function duplicatePrCreate(
  step: OrchestratedStep, calls: ReadonlyArray<{ bash?: string }>,
): string | undefined {
  const pr = step.pr;
  if (!pr?.prUrl || pr.prState === 'closed') return undefined;
  if (!calls.some((c) => typeof c.bash === 'string' && opensPr(c.bash.trim()))) return undefined;
  return pr.prUrl;
}

const LANDS_RE = /^git\s+(?:commit|push)(\s|$)/;

// Why landing this draft would ship a screen the visual loop hasn't settled on, or undefined if it
// wouldn't. Daemon-derived, so it holds even when the controller's prose doesn't.
export function unkeptVisualLoop(
  step: OrchestratedStep, calls: ReadonlyArray<{ bash?: string }>,
): string | undefined {
  const loop = visualLoop(step);
  if (loop.status === 'off' || loop.kept) return undefined;
  const lands = calls.some((c) => typeof c.bash === 'string' && (LANDS_RE.test(c.bash.trim()) || opensPr(c.bash.trim())));
  if (!lands) return undefined;
  if (loop.status === 'running' || !loop.best) {
    return `this step runs the visual lens and its loop hasn't ended (${loop.passes.length} pass(es) so far). `
      + 'Run it to a `ship` or until it stops improving (§3c), keep the best, then land.';
  }
  const sk = loop.bestSnapshot?.id ?? loop.best.snapshotId;
  return `the visual loop ended (${loop.status}) with best pass ${loop.best.pass} (${sk}), but the worktree `
    + `is not on ${sk}'s tree. If no restore has run for it, restore with a \`code.implement-ui\` round; `
    + 'if one already ran, take the visual loop\'s fallback gate (§3c V9) and have the user make the remaining '
    + 'paths match. Land once the loop is kept.';
}

// Refusal for a `code.review-visual` dispatch, or undefined if it may run.
function visualReviewRefusal(step: OrchestratedStep): string | undefined {
  if (!visualLensOn(step)) {
    return '`code.review-visual` runs only when the planner set `inputs.lenses` to include `visual`, '
      + "and this step's inputs don't. `code.review-diff` is the review here; if the user asked for a "
      + 'visual review, `replan` with that request.';
  }
  const loop = visualLoop(step);
  if (loop.status === 'shipped' || loop.status === 'exhausted') {
    const sk = loop.bestSnapshot?.id ?? loop.best?.snapshotId;
    return `the visual loop is over (${loop.status} at pass ${loop.passes.at(-1)?.pass}; best pass `
      + `${loop.best?.pass}, ${sk}). Keep the best — a \`code.implement-ui\` round restoring ${sk} if the `
      + 'worktree is not on it — then run the code review rows.';
  }
  if (!loop.unreviewedSnapshot) {
    return `nothing new to review: the latest snapshot ${loop.latestSnapshot?.id ?? '(none yet)'} already has `
      + 'a visual pass, or one in flight. Run a `code.implement-ui` round first — its submit is what takes '
      + 'the next snapshot.';
  }
  return undefined;
}

// One pass, not a loop.
function uxReviewRefusal(step: OrchestratedStep): string | undefined {
  if (!uxLensOn(step)) {
    return '`code.review-ux` runs only when the planner set `inputs.lenses` to include `ux`, '
      + "and this step's inputs don't. `code.review-diff` is the review here; if the user asked for a "
      + 'UX review, `replan` with that request.';
  }
  const pass = step.dispatches.find((d) => d.action === UX_REVIEW && d.status !== 'failed');
  if (pass) {
    return `\`code.review-ux\` is one pass, and this step already has one (${pass.id}, ${pass.status}). `
      + 'Later review passes run `code.review-diff` only; a failed pass is retried with `retryOf`.';
  }
  return undefined;
}

export const SPEC_GATED_ACTIONS: readonly string[] = ['code.plan', 'code.implement'];

// Steps already past the spec before this existed are stamped once at load (jobs-migrate.ts).
function specGateBlocks(step: OrchestratedStep, pre: EffectivePreapprovals, action: string): boolean {
  return pre.spec === 'gate' && SPEC_GATED_ACTIONS.includes(action) && step.specApprovedAt === undefined;
}

const SPEC_GATE_REASON = 'the spec has not been approved, and this step gates its spec. Take a `code.spec` '
  + 'round with note `gate: raise the spec gate`: it writes the spec if there is none and '
  + 'opens the gate, with decisions when the spec has forks. Do not gate it yourself. Plan and implement once the user approves.';

// The user always wants blockers fixed, yet controllers kept gating "fix, land as is, or
// defer?" after a few passes — the row-7 prose alone didn't hold. Reads the two artifacts'
// first lines (`pass <n> — blocking`, `addressed pass <n>`), the same ones the ladder keys on.
export function unfixedBlockingPass(step: OrchestratedStep): number | undefined {
  if (step.controller !== 'code.orchestrate-pr') return undefined;
  const m = /^\s*pass\s+(\d+)\s*[—–-]+\s*blocking\b/i.exec(step.artifacts?.review ?? '');
  if (!m) return undefined;
  const pass = Number(m[1]);
  const fixed = /^\s*addressed\s+pass\s+(\d+)\b/i.exec(step.artifacts?.reviewFixes ?? '');
  return fixed && Number(fixed[1]) >= pass ? undefined : pass;
}

const IMPLEMENT_ACTIONS: readonly string[] = ['code.implement', 'code.implement-ui'];
const heldReplan = (step: OrchestratedStep) => !!step.attempts?.some((a) => a.kind === 'replan');

// Why this step's first implement round must not run, or undefined. Off once the step has
// been through the planner on a replan: keeping it as is then is the planner's call, and the
// user approved that amendment.
export function oversizedPlan(step: OrchestratedStep, action: string): string | undefined {
  if (step.controller !== 'code.orchestrate-pr' || !IMPLEMENT_ACTIONS.includes(action)) return undefined;
  const plan = step.artifacts?.implPlan;
  if (!plan || step.artifacts?.implementation) return undefined;
  if (heldReplan(step)) return undefined;
  const size = planSize(plan);
  if (!size) {
    return '`artifacts.implPlan` has no size line. Its first line must be `size: <n> files, ~<m> lines` '
      + '(hand-written files created or modified, and the lines they add; tests and generated files '
      + 'excluded). Take a `self-round` as `code.plan` to rewrite the plan with it.';
  }
  if (!planOverLimit(plan)) return undefined;
  const { files, lines } = size;
  return `the plan is ${files} files and ~${lines} lines, past this step's limit (${PLAN_MAX_FILES} files, `
    + `${PLAN_MAX_LINES} lines). Review findings grow with the surface, so a PR this size runs pass after `
    + 'pass. Do not implement it: `replan`, with `reason` starting `oversized:` and a `suggestion` '
    + 'that splits the step into PRs within that limit, one concern apiece (state logic and '
    + 'its tests before the screen that shows it), naming what this step keeps and what each new '
    + 'step after it builds.';
}

// Why a new review pass must not run on a diff this size, or undefined. The plan check above
// trusts an estimate; this one reads the worktree, because a 480-line plan that lands at 734
// hand-written lines in 13 files runs pass after pass all the same. Off on a kept step, for
// the same reason as oversizedPlan.
export function oversizedDiff(step: OrchestratedStep, size: Size | undefined): string | undefined {
  if (step.controller !== 'code.orchestrate-pr' || !size || heldReplan(step) || !diffOverLimit(size)) return undefined;
  return `the uncommitted change is ${size.files} hand-written files and ${size.lines} added lines, past `
    + `this step's limit (${PLAN_MAX_FILES} files, ${PLAN_MAX_LINES} lines). Reviewing it would run pass after `
    + 'pass. Do not review it: `replan`, with `reason` starting `oversized:` and a `suggestion` that '
    + 'splits it into PRs within that limit, one concern apiece, naming what this step keeps and '
    + 'what each new step after it builds. The worktree keeps the code: the re-run trims it to what '
    + 'this step keeps rather than writing it again.';
}

// Why the controller must stop fixing and re-reviewing, or undefined.
function stalledReview(step: OrchestratedStep): string | undefined {
  const stall = reviewStall(step);
  if (!stall) return undefined;
  if (heldReplan(step)) {
    return `${stall} This step has already been through a replan, so \`gate\` the user with the open `
      + 'findings as `draft` and ask whether to land as is with them as a follow-up, or take the step over.';
  }
  return `${stall} \`replan\`, with \`reason\` starting \`review-stalled:\` and the open findings in `
    + '`evidence`, and a `suggestion` for what lands now and which findings become a follow-up step.';
}

export function briefKey(action: string, brief: string): string {
  let h = 5381;
  for (let i = 0; i < brief.length; i++) h = ((h << 5) + h + brief.charCodeAt(i)) | 0;
  return `${action}#${(h >>> 0).toString(36)}`;
}

// `productive` describes the payload submitted alongside this move — whether it moved `phase`
// or changed an artifact's content. It is what keeps the self-round cap from rejecting a
// genuinely progressing round: the counter only ever gates rounds with nothing to show.
export function validateNext(
  step: OrchestratedStep, move: NextMove, info: ActionInfo, productive = false,
  pre: EffectivePreapprovals = GATED_PREAPPROVALS,
  diffSize: () => Size | undefined = () => undefined,
): PolicyVerdict {
  // `.failure` is checked alongside `state` — a failure that arrived without (yet) flipping
  // `state` to 'failed' is still terminal; see the matching guard in applyMove.
  if (step.state === 'resolved' || step.state === 'failed' || step.state === 'replan_requested' || step.failure) {
    return { kind: 'reject', reason: `step is already ${step.failure ? 'failed' : step.state}` };
  }
  if (move.kind === 'resolve') {
    const unmerged = unmergedOwnPr(step, pre);
    if (unmerged) {
      return {
        kind: 'reject',
        reason: `${unmerged} is still ${step.pr!.prState} and you own it — a resolve here settles the `
          + 'step as done and takes the PR out of the cockpit with work left on it. Merge it (a '
          + `self-round as ${MERGE_ACTION} once CI is green and review is approved), \`gate\` with `
          + 'the current state so the user can take it over, or `fail` with what is outstanding.',
      };
    }
    return { kind: 'allow', move };
  }
  if (move.kind === 'fail') return { kind: 'allow', move };
  // Not subject to unmergedOwnPr: whether to keep a step with an open PR is the planner's call.
  if (move.kind === 'replan') {
    if (!move.reason?.trim()) {
      return { kind: 'reject', reason: 'a replan move needs a reason — why the plan as written cannot succeed from here' };
    }
    const live = step.dispatches.filter((d) => d.status === 'queued' || d.status === 'running' || d.status === 'awaiting_approval');
    if (live.length) {
      return {
        kind: 'reject',
        reason: `${live.length} dispatch(es) still in flight — a replan now would strand them. `
          + '`wait` with untilAllDispatchesDone and ask on the turn they settle',
      };
    }
    return { kind: 'allow', move };
  }

  if (move.kind === 'self-round') {
    if (!productive && step.consecutiveSelfRounds >= MAX_CONSECUTIVE_SELF_ROUNDS) {
      return {
        kind: 'reject',
        reason: `${MAX_CONSECUTIVE_SELF_ROUNDS} self-rounds in a row that moved neither phase nor `
          + 'artifacts, and this one moved neither either — submit a self-round that reports real '
          + 'progress (a new phase, or an artifact with new content), or dispatch, wait, gate, '
          + 'resolve, or fail instead',
      };
    }
    if (move.action) {
      if (!info.sideEffects(move.action)) {
        return { kind: 'reject', reason: `unknown action ${JSON.stringify(move.action)}` };
      }
      const refusal = info.runtimeRefusal?.(move.action, 'self-round');
      if (refusal) return { kind: 'reject', reason: refusal };
      if (specGateBlocks(step, pre, move.action)) return { kind: 'reject', reason: SPEC_GATE_REASON };
      const oversized = oversizedPlan(step, move.action);
      if (oversized) return { kind: 'reject', reason: oversized };
      if (IMPLEMENT_ACTIONS.includes(move.action)) {
        const stalled = stalledReview(step);
        if (stalled) return { kind: 'reject', reason: stalled };
      }
    }
    return { kind: 'allow', move };
  }

  if (move.kind === 'dispatch') {
    if (move.dispatches.length === 0) return { kind: 'reject', reason: 'dispatch with no entries' };
    // Each entry would be stamped with the same snapshot, so a second one only re-scores one tree.
    if (move.dispatches.filter((d) => d.action === VISUAL_REVIEW).length > 1) {
      return { kind: 'reject', reason: 'one `code.review-visual` per dispatch: every entry would judge the same snapshot' };
    }
    if (move.dispatches.filter((d) => d.action === UX_REVIEW).length > 1) {
      return { kind: 'reject', reason: 'one `code.review-ux` per dispatch: the ux lens is a single pass' };
    }
    const byKey = new Map(step.dispatches.map((d) => [briefKey(d.action, d.brief), d]));
    const byId = new Map(step.dispatches.map((d) => [d.id, d]));
    // A target that's already been named by a retry is no longer the most recent attempt —
    // without this, a controller that always retries the same original dispatch never hits
    // the cap check (which reads the NAMED target's frozen attempts, not the chain's length),
    // and the retry loop this task exists to bound would run forever.
    const alreadyRetried = new Set(step.dispatches.filter((d) => d.retryOf).map((d) => d.retryOf!));
    const retriedInThisMove = new Set<string>();
    for (const d of move.dispatches) {
      if (!info.sideEffects(d.action)) {
        return { kind: 'reject', reason: `unknown action ${JSON.stringify(d.action)}` };
      }
      const refusal = info.runtimeRefusal?.(d.action, 'dispatch');
      if (refusal) return { kind: 'reject', reason: refusal };
      if (specGateBlocks(step, pre, d.action)) return { kind: 'reject', reason: SPEC_GATE_REASON };
      // A malformed ref is a dead end past this point: provision() throws on a readonly with no
      // repoCwd, and treats any *unknown* kind as readonly — so a typo silently downgrades the
      // child to a detached checkout instead of being refused.
      const wsErr = workspaceError(d.workspace);
      if (wsErr) return { kind: 'reject', reason: `${d.action}: ${wsErr}` };
      if (d.workspace?.kind === 'writable') {
        return {
          kind: 'reject',
          reason: `${d.action} asks for a writable workspace. A dispatch cannot hold one — the branch `
            + 'belongs to you, and a second worktree on it would move yours out from under your session. '
            + 'Make the edit yourself in a self-round bound to an editing action, or dispatch a read-only '
            + 'child that reports what to change and apply it on a self-round.',
        };
      }
      if (d.action === VISUAL_REVIEW) {
        const refusal = visualReviewRefusal(step);
        if (refusal) return { kind: 'reject', reason: refusal };
      }
      if (d.action === UX_REVIEW) {
        const refusal = uxReviewRefusal(step);
        if (refusal) return { kind: 'reject', reason: refusal };
      }
      if (d.action === REVIEW_DIFF && !d.retryOf) {
        const refusal = stalledReview(step) ?? oversizedDiff(step, diffSize());
        if (refusal) return { kind: 'reject', reason: refusal };
      }
      if (d.retryOf) {
        const target = byId.get(d.retryOf);
        if (!target) return { kind: 'reject', reason: `retryOf ${JSON.stringify(d.retryOf)} names no dispatch on this step` };
        if (target.status !== 'failed') {
          return { kind: 'reject', reason: `retryOf must name a failed dispatch; ${d.retryOf} is ${target.status}` };
        }
        if (target.action !== d.action) {
          return {
            kind: 'reject',
            reason: `retryOf ${d.retryOf} is a ${target.action} dispatch — a retry must name a failed dispatch of the same action`,
          };
        }
        if (alreadyRetried.has(d.retryOf) || retriedInThisMove.has(d.retryOf)) {
          return {
            kind: 'reject',
            reason: `${d.retryOf} has already been retried — name the most recent attempt, not the original`,
          };
        }
        if (target.attempts >= MAX_DISPATCH_ATTEMPTS) {
          return { kind: 'reject', reason: `${d.action} already attempted ${target.attempts}× — change the approach or give up` };
        }
        retriedInThisMove.add(d.retryOf);
        continue;
      }
      if (byKey.has(briefKey(d.action, d.brief))) {
        return {
          kind: 'reject',
          reason: `already dispatched ${d.action} with this brief. If it failed for a transient reason `
            + '(an MCP server not authenticated, a network blip, infra), re-dispatch with retryOf set to that '
            + "dispatch's id. Otherwise change the brief — repeating it verbatim will fail the same way.",
        };
      }
    }
    return { kind: 'allow', move };
  }

  if (move.kind === 'gate') {
    const pass = unfixedBlockingPass(step);
    if (pass !== undefined && !(heldReplan(step) && reviewStall(step))) {
      return {
        kind: 'reject',
        reason: `review pass ${pass} reported blocking findings and no fix round has addressed it. `
          + 'Blocking findings are always fixed, never put to the user — do not ask whether to fix, '
          + 'land as is, or defer. Take a `self-round` as `code.implement` with the findings verbatim '
          + 'in `note` (row 7), then re-review. If a finding cannot be fixed inside this step at all, '
          + '`replan` with why.',
      };
    }
  }

  if (move.kind === 'gate' && move.choices !== undefined) {
    const labels = Array.isArray(move.choices) ? move.choices.map((c) => (typeof c === 'string' ? c.trim() : '')) : [];
    if (labels.length < 2 || labels.length > 4 || labels.some((c) => !c) || new Set(labels).size !== labels.length) {
      return { kind: 'reject', reason: 'gate `choices` must be 2-4 distinct, non-empty labels — or omit it for a plain approve/decline gate' };
    }
  }

  // A wait naming nothing to wake on can never be satisfied: waitSatisfied has no condition to
  // match and the step parks with no gate for the user to resolve. Refuse it at the boundary —
  // a controller reaching for a park and getting the shape slightly wrong should be told, not
  // hung.
  //
  // A controller-armed `resumeAt` is refused outright, which is why it isn't in that list. The
  // daemon is what wakes a step: the watcher fires on every signal a ladder reads, down to the
  // branch landing on origin before any PR exists. A self-armed timer can only ever wake the
  // controller to discover nothing changed — and it costs two rounds each time (the delivery
  // plus the re-armed wait), which is how a step burns its budget polling instead of working.
  if (move.kind === 'wait') {
    const w = move.wait;
    if (w.resumeAt !== undefined) {
      return {
        kind: 'reject',
        reason: 'do not arm your own timer. `resumeAt` is not yours to set — the daemon wakes you '
          + 'when something real happens. Re-submit the same wait with `events` naming what you are '
          + 'actually waiting for (ci, review-state, pr-state, pr-comments, head-moved, dispatches); '
          + '`head-moved` covers the user pushing the branch, whether or not a PR exists yet. If '
          + 'nothing on that list can end the wait, `gate` the user instead — a gate costs no rounds '
          + 'and waits forever.',
      };
    }
    if (!w.events?.length && !w.untilAllDispatchesDone) {
      return {
        kind: 'reject',
        reason: 'a wait must name something to wake on: `events` (ci, review-state, pr-state, '
          + 'pr-comments, head-moved, dispatches) or `untilAllDispatchesDone: true`. To think '
          + 'without parking, take a self-round instead; to park on a human, take a gate.',
      };
    }
  }

  return { kind: 'allow', move };
}
