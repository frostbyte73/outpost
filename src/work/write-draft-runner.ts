import type { JobRecord, OrchestratedStep, Preapprovals, Step } from './work-types.js';
// A submit against a step that's already done is a stale or duplicate call; re-parking it
// would resurrect a terminal step and re-ask the user about something already settled.
import { isTerminalStep as isTerminal } from '../steps/index.js';
import { confirmationsRequired } from '../permissions/dangerous-writes.js';
import { duplicatePrCreate, unkeptVisualLoop } from '../steps/orchestrated-policy.js';
import { anyPreapproved, effectivePreapprovals, type EffectivePreapprovals } from './preapprovals.js';
import { classifyDraft, prNumberOf } from './preapproval-classify.js';
import { draftEdit, factsFingerprint, type DraftVerdictDetail } from './draft-verdict.js';
import { writeDecisionHooks } from '../decisions/calls.js';
import { writeRefs, type DecisionArgs, type DecisionIntake } from '../decisions/intake.js';
import type { DraftKey } from '../decisions/store.js';
import {
  extractFileReferences, hashFileContents, sameRaiser, writeFileContents,
  type DraftRaisedBy, type PinnedCall, type WriteDraft,
} from './write-draft.js';

export interface DraftHost {
  now(): number;
  newId(): string;
  getJob(jobId: string): JobRecord | undefined;
  getStep(jobId: string, stepId: string): Step | undefined;
  mutateStep(jobId: string, stepId: string, fn: (s: Step) => Step): void;
  appendStepEvent(jobId: string, stepId: string, who: 'user' | 'session' | 'system', body: string): void;
  // Resumes whichever session actually owns this draft's next turn — an ActionStep's own
  // session, an orchestrated step's controller, or the specific dispatch that raised it.
  // Routing by raiser matters: dispatchActionResume is a no-op for anything but an ActionStep.
  // `action` is the draft's own `action` field — for a controller raiser this is what the
  // resumed round has to rebind to (whichever sub-action actually drafted the write), not the
  // controller's own action; resumeControllerRound defaults to the controller when no action is
  // given, which is correct for a plain wake-up but wrong here.
  // Resolves once the resume has been handed to the launcher.
  resumeRaiser(jobId: string, stepId: string, raisedBy: DraftRaisedBy, action: string): void | Promise<void>;
  // The raiser may still redraft on its own, or the user is driving it
  raiserBusy?(sessionId: string, launchKey: string): boolean;
  settleDispatch(jobId: string, stepId: string, dispatchId: string, reason: string): void;
  // Wakes a parked controller with the deny outcome, out of band from the normal
  // shouldDeliver pull cycle (mirrors resolveGate's decline path) — a plain inbox push is
  // silently dropped while the step is still `gate_pending_approval` (gate-resolved isn't a
  // user-message, the only kind shouldDeliver accepts in that state).
  notifyControllerDenied(jobId: string, stepId: string, feedback: string): void;
  declineStep(jobId: string, stepId: string, reason: string): void;
  journal(action: string, jobId: string, stepId: string, outcome: string, lesson: string): void;
  // Undefined means the PR is ready to merge; a string names the unmet condition.
  mergeReadiness?(jobId: string, stepId: string, prNumber: number, sha: string): Promise<string | undefined>;
  rerunReadiness?(jobId: string, stepId: string, runId: string): Promise<string | undefined>;
  approveReadiness?(jobId: string, stepId: string, prNumber: number): Promise<string | undefined>;
  preapprovalDefaults?(): Preapprovals | undefined;
  mergingFromBase?(stepId: string, baseBranch: string): Promise<boolean>;
  prReviewers?(repoCwd: string): string[];
  // Called before the verdict's own mutation, which is what the run ledger pairs it with.
  noteVerdict?(jobId: string, stepId: string, detail: DraftVerdictDetail): void;
  decisions?: DecisionIntake;
}

// One sequence per raiser, as a redraft from the same raiser replaces its pending draft
export const draftKey = (jobId: string, stepId: string, r: DraftRaisedBy): DraftKey =>
  ({ jobId, stepId, draftKind: 'write_draft', draftRef: `raiser:${r.kind === 'dispatch' ? r.dispatchId : r.kind}` });

// Kept on the step, not a draft, so removing another draft can't lose it; a Retry or a kept re-run starts a new session, which ends it
export function changesAskedOf(s: Step): string[] {
  return s.type === 'orchestrated' && s.changesAsked && s.changesAsked.sessionId === s.sessionId ? s.changesAsked.actions : [];
}

export function withChangesAsked<S extends Step>(s: S, actions: string[]): S {
  if (s.type !== 'orchestrated') return s;
  return { ...s, changesAsked: actions.length ? { sessionId: s.sessionId, actions: [...new Set(actions)] } : undefined };
}

// A draft nothing will run, denied or superseded, ends the hold on its action
export const releaseChangesAsked = <S extends Step>(s: S, actions: string[]): S =>
  withChangesAsked(s, changesAskedOf(s).filter((a) => !actions.includes(a)));

function prOf(s: Step | undefined) {
  return s?.type === 'orchestrated' ? s.pr : undefined;
}

function isStale(host: DraftHost, jobId: string, stepId: string, d: WriteDraft): boolean {
  return d.factsAtDraft !== undefined && d.factsAtDraft !== factsFingerprint(prOf(host.getStep(jobId, stepId)));
}

// accept/revise/deny's shared "resolve a PENDING draft by id, or explain precisely why not"
// step. Split into two misses rather than one: an id that matches nothing (stale card, typo,
// wrong job) is a 404 — refresh and look again; an id that matches an already-approved draft
// is a 409 — someone else's decision already landed, retrying this one won't help. Folding
// both into a single "no pending draft" miss (the previous shape) left the PWA no way to word
// those two cases differently for the user.
type DraftLookup = { found: true; draft: WriteDraft } | { found: false; result: DraftDecisionResult };

function findPendingDraft(step: Step, draftId: string, stepId: string): DraftLookup {
  const any = step.drafts?.find((d) => d.id === draftId);
  if (!any) return { found: false, result: { ok: false, reason: `no draft ${draftId} on step ${stepId}`, status: 404 } };
  if (any.approvedAt) {
    return { found: false, result: { ok: false, reason: `draft ${draftId} on step ${stepId} is already decided`, status: 409 } };
  }
  return { found: true, draft: any };
}

export function replaceDraft(step: Step, draftId: string, fn: (d: WriteDraft) => WriteDraft): Step {
  return { ...step, drafts: (step.drafts ?? []).map((d) => d.id === draftId ? fn(d) : d) };
}

// The MCP tool's error channel: a session calling submit_write_draft against a step that
// can't currently accept one (already terminal, wrong dispatch state, ...) needs a real
// failure back, not a silent no-op it can't distinguish from success — a call denied here
// would otherwise hang waiting for a decision the daemon never parked.
export type SubmitDraftResult = { ok: true; autoApproved?: boolean; warnings?: string[] } | { ok: false; reason: string };

// Same shape as SubmitDraftResult, same reason: the HTTP routes (accept/revise/deny) need to
// tell a refused decision apart from a no-op success too, rather than answering 200 with
// nothing changed. `status` is the one addition over SubmitDraftResult — an HTTP route needs
// to pick a status code, an MCP tool call does not — and is optional (defaults to 409 at the
// route) because most refusal reasons here ARE a state conflict, not a missing resource.
export type DraftDecisionResult = { ok: true } | { ok: false; reason: string; status?: 404 | 409 };

export async function submitDraft(
  host: DraftHost, jobId: string, stepId: string,
  incoming: Omit<WriteDraft, 'id' | 'requestedAt'>, args: DecisionArgs = {},
): Promise<SubmitDraftResult> {
  const step = host.getStep(jobId, stepId);
  if (!step) return { ok: false, reason: `no step ${stepId} on job ${jobId}` };
  if (isTerminal(step)) return { ok: false, reason: 'step is already terminal' };
  // A controller-run step (`type: 'orchestrated'`) has no top-level session of its own for a
  // dispatch-less draft — a `{kind:'step'}` raiser only makes sense for an ActionStep. Coerce
  // it to `controller` so resumeRaiser/declineStep route to the controller's own session
  // instead of a step role that doesn't exist for this step type.
  const raisedBy = incoming.raisedBy.kind === 'step' && step.type === 'orchestrated'
    ? { kind: 'controller' as const }
    : incoming.raisedBy;

  if (raisedBy.kind === 'dispatch') {
    if (step.type !== 'orchestrated') return { ok: false, reason: 'dispatchId given but step is not orchestrated' };
    const d = step.dispatches.find((x) => x.id === raisedBy.dispatchId);
    if (!d) return { ok: false, reason: `no dispatch ${raisedBy.dispatchId} on step ${stepId}` };
    // The wire `dispatchId` is trusted (there is no session identity at the MCP boundary), and
    // the controller's own envelope lists every sibling dispatch id — a controller that
    // (mistakenly or not) names a `queued` child here would otherwise flip it straight to
    // `awaiting_approval` before it ever spawns: the parked launch's `run()` requires
    // `status === 'queued'` and refuses, `dispatchResume` early-returns on the still-missing
    // `sessionId`, and `untilAllDispatchesDone` never clears — a permanent, silent hang. Only a
    // dispatch that has actually spawned (and isn't already settled) may raise a draft.
    if (!d.sessionId || (d.status !== 'running' && d.status !== 'awaiting_approval')) {
      return { ok: false, reason: `dispatch ${raisedBy.dispatchId} is not a running child (status: ${d.status})` };
    }
  } else if (step.state !== 'running' && step.state !== 'gate_pending_approval') {
    // A dispatch's own status (checked above) gates a dispatch-raised draft; the parent
    // step's top-level state doesn't — it's routinely `waiting` while dispatches are in
    // flight, and that's not a reason to refuse the dispatch's own review request.
    return { ok: false, reason: `step is in state ${step.state}, not accepting a draft` };
  }

  if (step.type === 'orchestrated') {
    const existing = duplicatePrCreate(step, incoming.calls);
    if (existing) {
      return {
        ok: false,
        reason: `${existing} already exists for this step (${step.pr?.prState ?? 'open'}) — a second `
          + '`gh pr create` on the same branch is not what you want, and the user has nothing to '
          + 'approve here. Re-read `pr` in the envelope rather than your memo: the row that opens the '
          + 'PR is falsified, and the row matching these facts is below it. Report that move with '
          + 'submit_step_progress instead.',
      };
    }
    const unkept = unkeptVisualLoop(step, incoming.calls);
    if (unkept) return { ok: false, reason: unkept };
  }

  const key = draftKey(jobId, stepId, raisedBy);
  const hooks = writeDecisionHooks(incoming.action, incoming.calls, incoming.summary);
  // Every controller round drafts under one raiser key: only the same action redrafting its pending draft carries verdicts over
  const pending = (step.drafts ?? []).find((d) => !d.approvedAt && sameRaiser(d.raisedBy, raisedBy));
  const otherAction = pending !== undefined && pending.action !== incoming.action;
  const fresh = !!hooks && (otherAction || !pending);
  // Read before the settle below can close it
  const priorHold = raisedBy.kind === 'controller' && changesAskedOf(step).includes(incoming.action)
    ? 'you asked for changes to this draft, so approve it yourself'
    : !pending || otherAction ? undefined : host.decisions?.held(key);
  let taken;
  try {
    taken = host.decisions?.take({ action: incoming.action, key, args, refs: () => writeRefs(incoming.calls), hooks, fresh });
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }

  const draft: WriteDraft = {
    ...incoming, raisedBy, id: host.newId(), requestedAt: host.now(),
    draftedCalls: incoming.calls, factsAtDraft: factsFingerprint(prOf(step)),
  };

  host.mutateStep(jobId, stepId, (s) => {
    // A redraft replaces the pending draft from the same raiser rather than stacking:
    // only the latest payload is the one the user is deciding on.
    const kept = (s.drafts ?? []).filter((d) => d.approvedAt || !sameRaiser(d.raisedBy, raisedBy));
    const carried = (s.drafts ?? []).find((d) => !d.approvedAt && sameRaiser(d.raisedBy, raisedBy));
    const withFeedback = carried?.feedback?.length
      ? { ...draft, feedback: carried.feedback }
      : draft;
    const next = { ...s, drafts: [...kept, withFeedback], updatedAt: host.now() };
    if (raisedBy.kind === 'dispatch') {
      if (next.type !== 'orchestrated') return next;
      return {
        ...next,
        dispatches: next.dispatches.map((d) =>
          d.id === raisedBy.dispatchId ? { ...d, status: 'awaiting_approval' as const } : d),
      };
    }
    return { ...next, state: 'gate_pending_approval' as const };
  });

  host.appendStepEvent(jobId, stepId, 'session', `${incoming.action} — draft ready for your approval`);
  // Settled only once the draft is stored, so a refused submit leaves the draft it replaced still held by its sequence
  if (otherAction || (hooks && (fresh || !taken))) host.decisions?.settle(key);
  // Saved before the auto-approve, whose acceptDraft settles it
  const warnings = taken ? host.decisions!.save(taken).warnings : [];
  const extra = warnings.length ? { warnings } : {};
  if (await tryAutoApprove(host, jobId, stepId, draft.id, priorHold)) return { ok: true, autoApproved: true, ...extra };
  return { ok: true, ...extra };
}

// Controllers only: a dispatch is a read-only child, and no pre-approval covers an action step's writes.
async function tryAutoApprove(host: DraftHost, jobId: string, stepId: string, draftId: string, priorHold?: string): Promise<boolean> {
  const step = host.getStep(jobId, stepId);
  const draft = step?.drafts?.find((d) => d.id === draftId);
  if (step?.type !== 'orchestrated' || !draft || draft.raisedBy.kind !== 'controller') return false;
  const pre = effectivePreapprovals(host.preapprovalDefaults?.(), host.getJob(jobId)?.preapprovals, step.preapprovals);
  if (!anyPreapproved(pre)) return false;
  const held = priorHold ?? host.decisions?.held(draftKey(jobId, stepId, draft.raisedBy));
  if (held) return recordMiss(host, jobId, stepId, draftId, held);
  if (step.workspace.kind === 'readonly' && step.controller === 'code.orchestrate-review') {
    return tryAutoApproveReview(host, jobId, stepId, step, draft, pre);
  }
  if (step.workspace.kind !== 'writable') return false;

  const mergeFromBase = step.baseBranch && host.mergingFromBase
    ? await host.mergingFromBase(stepId, step.baseBranch).catch(() => false)
    : false;
  const coverage = classifyDraft(draft.calls, {
    pre,
    branch: step.workspace.branch,
    baseBranch: step.baseBranch,
    mergeFromBase,
    reviewers: host.prReviewers?.(step.workspace.repoCwd) ?? [],
    prNumber: prNumberOf(step.pr?.prUrl),
    commentIds: new Set((step.pr?.comments ?? []).flatMap((c) => c.commentId === undefined ? [] : [c.commentId])),
  });
  let miss = coverage.covered ? undefined : coverage.reason;
  if (coverage.covered && coverage.mergeSha) miss = await mergeMiss(host, jobId, stepId, step.pr?.prUrl, coverage.mergeSha);
  for (const runId of coverage.covered ? coverage.rerunIds ?? [] : []) {
    miss ??= await rerunMiss(host, jobId, stepId, runId);
  }
  if (miss === undefined && coverage.covered) {
    const res = await acceptDraft(host, jobId, stepId, draftId, draft.calls, {
      approvedBy: 'preapproval',
      feedbackSeen: draft.feedback?.length ?? 0,
      event: `auto-approved (${coverage.settings.join(', ')}): ${describeCalls(draft.calls)}`,
    });
    if (res.ok) return true;
    miss = res.reason;
  }
  return recordMiss(host, jobId, stepId, draftId, miss);
}

function recordMiss(host: DraftHost, jobId: string, stepId: string, draftId: string, reason: string | undefined): false {
  host.mutateStep(jobId, stepId, (s) => replaceDraft(s, draftId, (d) => ({ ...d, autoApproveMiss: reason })));
  return false;
}

async function tryAutoApproveReview(
  host: DraftHost, jobId: string, stepId: string, step: OrchestratedStep, draft: WriteDraft, pre: EffectivePreapprovals,
): Promise<boolean> {
  const prNumber = prNumberOf(step.pr?.prUrl ?? (typeof step.inputs?.prUrl === 'string' ? step.inputs.prUrl : undefined));
  const coverage = classifyDraft(draft.calls, { pre, branch: '', reviewOnly: true, prNumber, commentIds: new Set() });
  let miss = coverage.covered ? undefined : coverage.reason;
  if (coverage.covered) {
    if (prNumber === undefined || !host.approveReadiness) miss = 'the PR could not be re-read';
    else {
      try {
        const blocker = await host.approveReadiness(jobId, stepId, prNumber);
        if (blocker !== undefined) miss = `not approving: ${blocker}`;
      } catch (e) {
        miss = `PR re-read failed: ${(e as Error).message ?? e}`;
      }
    }
  }
  if (miss === undefined && coverage.covered) {
    const res = await acceptDraft(host, jobId, stepId, draft.id, draft.calls, {
      approvedBy: 'preapproval',
      feedbackSeen: draft.feedback?.length ?? 0,
      event: `auto-approved (approvePr): ${describeCalls(draft.calls)}`,
    });
    if (res.ok) return true;
    miss = res.reason;
  }
  return recordMiss(host, jobId, stepId, draft.id, miss);
}

async function mergeMiss(
  host: DraftHost, jobId: string, stepId: string, prUrl: string | undefined, sha: string,
): Promise<string | undefined> {
  const n = prNumberOf(prUrl);
  if (n === undefined || !host.mergeReadiness) return 'merge readiness could not be checked';
  try {
    const blocker = await host.mergeReadiness(jobId, stepId, n, sha);
    return blocker === undefined ? undefined : `not ready to merge: ${blocker}`;
  } catch (e) {
    return `merge readiness check failed: ${(e as Error).message ?? e}`;
  }
}

async function rerunMiss(host: DraftHost, jobId: string, stepId: string, runId: string): Promise<string | undefined> {
  if (!host.rerunReadiness) return 'the run could not be checked';
  try {
    const blocker = await host.rerunReadiness(jobId, stepId, runId);
    return blocker === undefined ? undefined : `not re-running run ${runId}: ${blocker}`;
  } catch (e) {
    return `run ${runId} check failed: ${(e as Error).message ?? e}`;
  }
}

// The terminal-step check below is duplicated (identically) at the top of acceptDraft,
// reviseDraft, and denyDraft rather than folded into findPendingDraft: findPendingDraft is a
// pure lookup used only after this gate passes, and inlining the terminal check into it would
// hide the asymmetry described there behind one shared function two of three callers don't
// obviously need — each call site should read as "refuse if terminal, THEN look up the draft."
export async function acceptDraft(
  host: DraftHost, jobId: string, stepId: string, draftId: string, calls: PinnedCall[],
  // feedbackSeen: how much feedback the draft carried when a pre-approval chose to approve it
  opts: { approvedBy?: 'preapproval'; event?: string; feedbackSeen?: number } = {},
): Promise<DraftDecisionResult> {
  const step = host.getStep(jobId, stepId);
  if (!step) return { ok: false, reason: `no step ${stepId} on job ${jobId}`, status: 404 };
  // For an ORCHESTRATED step this is defence-in-depth: settleOrchestratedStep already drops a
  // step's pending drafts when it settles (see engine.ts), so findPendingDraft below would
  // normally already miss on its own. For an ACTION step it is the ONLY gate — nothing prunes
  // an ActionStep's drafts on failure (settleOrchestratedStep early-returns for non-orchestrated
  // steps), so a draft raised before a provisioning failure stays pending forever otherwise,
  // and this check is what stops accept/revise/deny from reviving a dead step through it.
  if (isTerminal(step)) return { ok: false, reason: 'step is already terminal', status: 409 };
  const lookup = findPendingDraft(step, draftId, stepId);
  if (!lookup.found) return lookup.result;
  const draft = lookup.draft;
  if (!calls.length) return { ok: false, reason: 'calls must be a non-empty array' };

  // Per-call verdicts: the user answers each call in the same submission they edit it in, so a
  // draft that got two things right and one wrong doesn't need a redraft round-trip to fix. A
  // skipped call is stripped of everything but its identity — it is never pinned, so it can
  // never be consumed, and nothing about it needs verifying.
  const keep = calls.filter((c) => !c.skip);
  const skippedCalls: PinnedCall[] = calls
    .filter((c) => c.skip)
    .map((c) => ({ id: c.id, label: c.label, bash: c.bash, tool: c.tool }));
  // Every call skipped is a real, final decision — "post none of these" — not a complaint about
  // the action having been run, so it settles the draft rather than pinning an empty payload.
  // Pinning nothing would be worse than useless: writeGateFor reports a draft with no
  // unconsumed pins as spent, so the resumed session would see no gate at all and draft the
  // same calls again.
  // `calls`, not `skippedCalls`: every call is skipped on this path, and the lesson is built
  // from the drafted bodies that the stripping above throws away.
  if (!keep.length) {
    host.noteVerdict?.(jobId, stepId, {
      edit: draftEdit(draft.draftedCalls ?? draft.calls, []), stale: isStale(host, jobId, stepId, draft),
    });
    return settleUnrun(host, jobId, stepId, step, draft, calls);
  }

  // Rebuild from the identity/payload fields only (allowlist, not a denylist of consumption
  // fields) — a freshly approved draft has no pin history yet, whatever the caller's `calls`
  // payload happens to carry over from an earlier round (e.g. a revise-then-reaccept echoing
  // the previous calls array back), and a future consumption field added to PinnedCall should
  // have to be deliberately added here too, not silently pass through by default (round 3,
  // MINOR 4). `fileDigests` is computed below, from THESE rebuilt calls — never accepted from
  // the wire — so a client cannot smuggle in a digest of its own choosing either. `files` is
  // deliberately NOT carried into `rebuilt`: it's read straight off `calls[i]` below, used to
  // write the approved body, then dropped — the persisted pin is the digest, never a second
  // copy of the content.
  const rebuilt = keep.map((c) => ({ id: c.id, label: c.label, bash: c.bash, tool: c.tool }));

  // A `confirm`-risk finding (force-push, --mirror, gh pr merge --admin) is pinnable only when
  // the user acknowledged that specific finding for that specific call. Recomputed HERE from
  // the submitted command, not read off the draft: the user edits the command in the textarea,
  // so a force flag typed in after the draft was raised has to face this too. `ack` is dropped
  // from `rebuilt` above by the explicit field pick, so nothing about the acknowledgement is
  // persisted onto the pin — it governs whether the pin is created at all.
  for (const c of keep) {
    if (!c.bash) continue;
    const required = confirmationsRequired(c.bash);
    const acked = new Set(c.ack ?? []);
    const missing = required.filter((f) => !acked.has(f.code));
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `"${c.bash}" needs an explicit confirmation before it can run: `
          + missing.map((f) => f.message).join(' '),
      };
    }
  }

  // A call whose payload references a file (--input/--body-file/--notes-file) is pinned by
  // command TEXT only, which says nothing about the file's CONTENT at execution time. If the
  // user's (possibly edited) submission carries inline content for that path — `calls[i].files`,
  // already validated by parseDraftCalls at the wire boundary (referenced by this bash, anchored
  // under /tmp/) — the daemon writes it here, then hashes what it JUST wrote, so the digest can
  // never drift from the approved body. Without an inline entry, behavior is unchanged: hash
  // whatever's already on disk. Either way the file must end up readable — a write failure or a
  // missing file makes an unverifiable pin, which is worse than refusing the accept outright.
  const pinned: PinnedCall[] = [];
  for (let i = 0; i < rebuilt.length; i++) {
    const c = rebuilt[i]!;
    if (!c.bash) { pinned.push(c); continue; }
    const paths = extractFileReferences(c.bash);
    if (paths === null) {
      return {
        ok: false,
        reason: `cannot confidently identify the file(s) "${c.bash}" references — refusing to `
          + 'approve a payload this daemon cannot verify at execution time',
      };
    }
    if (paths.length === 0) { pinned.push(c); continue; }
    // `keep[i]`, not `calls[i]` — `rebuilt` is built from the kept calls, so a skipped call
    // earlier in the submission would otherwise shift this lookup onto the wrong body.
    const inlineFiles = keep[i]!.files;
    const fileDigests: Record<string, string> = {};
    for (const path of paths) {
      const inline = inlineFiles?.[path];
      if (inline !== undefined && !(await writeFileContents(path, inline))) {
        return {
          ok: false,
          reason: `could not write the approved content to "${path}" — draft again`,
        };
      }
      const digest = await hashFileContents(path);
      if (!digest) {
        return {
          ok: false,
          reason: `file "${path}", referenced by an approved call, does not exist — draft `
            + 'again once it has been written',
        };
      }
      fileDigests[path] = digest;
    }
    pinned.push({ ...c, fileDigests });
  }
  // A redraft landing during the writes above replaced this draft, and its sequence isn't this approval's to settle
  const after = host.getStep(jobId, stepId);
  if (!after || isTerminal(after) || !findPendingDraft(after, draftId, stepId).found) {
    return { ok: false, reason: 'the draft changed while it was being approved; decide the new one', status: 409 };
  }
  // A Propose changes that landed while the pre-approval awaited its checks outranks it
  const feedbackNow = after.drafts?.find((d) => d.id === draftId)?.feedback?.length ?? 0;
  if (opts.feedbackSeen !== undefined && feedbackNow > opts.feedbackSeen) {
    return { ok: false, reason: 'you asked for changes while it was being approved', status: 409 };
  }

  if (opts.approvedBy !== 'preapproval') {
    host.noteVerdict?.(jobId, stepId, {
      edit: draftEdit(draft.draftedCalls ?? draft.calls, keep), stale: isStale(host, jobId, stepId, draft),
    });
  }
  const at = host.now();
  host.mutateStep(jobId, stepId, (s) => {
    // The drafted copy only matters until the verdict, and job JSON is rebroadcast on every mutation.
    const withDraft = { ...replaceDraft(s, draftId, ({ draftedCalls: _drafted, factsAtDraft: _facts, ...d }) => ({
      ...d,
      calls: pinned,
      ...(skippedCalls.length ? { skippedCalls } : {}),
      ...(opts.approvedBy ? { approvedBy: opts.approvedBy } : {}),
      autoApproveMiss: undefined,
      approvedAt: at,
    })), updatedAt: at };
    if (draft.raisedBy.kind === 'dispatch') {
      const dispatchId = draft.raisedBy.dispatchId;
      if (withDraft.type !== 'orchestrated') return withDraft;
      return {
        ...withDraft,
        dispatches: withDraft.dispatches.map((d) =>
          d.id === dispatchId ? { ...d, status: 'running' as const } : d),
      };
    }
    const running = { ...withDraft, state: 'running' as const };
    return draft.raisedBy.kind === 'controller' && opts.approvedBy !== 'preapproval' ? withChangesAsked(running, []) : running;
  });

  host.appendStepEvent(jobId, stepId, opts.approvedBy ? 'system' : 'user', opts.event ?? (skippedCalls.length
    ? `approved ${pinned.length} of ${calls.length} calls; skipped ${describeCalls(skippedCalls)}`
    : 'approved the write payload'));
  const key = draftKey(jobId, stepId, draft.raisedBy);
  // A pre-approval left the user nothing to decide, so what they never decided is recorded as the daemon's
  if (opts.approvedBy !== 'preapproval' || !host.decisions?.settleBySession(key).ok) host.decisions?.settle(key);
  host.resumeRaiser(jobId, stepId, draft.raisedBy, draft.action);
  return { ok: true };
}

export function reviseDraft(
  host: DraftHost, jobId: string, stepId: string, draftId: string, feedback: string,
): DraftDecisionResult {
  const note = feedback?.trim();
  if (!note) return { ok: false, reason: 'feedback must be a non-empty string' };
  const step = host.getStep(jobId, stepId);
  if (!step) return { ok: false, reason: `no step ${stepId} on job ${jobId}`, status: 404 };
  // See acceptDraft's comment: for an ActionStep this is the ONLY thing stopping a "Propose
  // changes" click from reviving a step that already failed provisioning — reviseDraft flips
  // `state` back to 'running' and calls resumeRaiser, which re-provisions the workspace.
  if (isTerminal(step)) return { ok: false, reason: 'step is already terminal', status: 409 };
  const lookup = findPendingDraft(step, draftId, stepId);
  if (!lookup.found) return lookup.result;
  const draft = lookup.draft;

  host.noteVerdict?.(jobId, stepId, { feedbackText: note, stale: isStale(host, jobId, stepId, draft) });
  const revise = host.newId();
  host.mutateStep(jobId, stepId, (s) => {
    const revised = replaceDraft(s, draftId, (d) => ({ ...d, feedback: [...(d.feedback ?? []), note], revising: { id: revise } }));
    const withFeedback = {
      ...(draft.raisedBy.kind === 'controller' ? withChangesAsked(revised, [...changesAskedOf(revised), draft.action]) : revised),
      updatedAt: host.now(),
    };
    if (draft.raisedBy.kind === 'dispatch') {
      const dispatchId = draft.raisedBy.dispatchId;
      if (withFeedback.type !== 'orchestrated') return withFeedback;
      return {
        ...withFeedback,
        dispatches: withFeedback.dispatches.map((d) =>
          d.id === dispatchId ? { ...d, status: 'running' as const } : d),
      };
    }
    return { ...withFeedback, state: 'running' as const };
  });

  host.appendStepEvent(jobId, stepId, 'user', note);
  // Until the resume reaches the launcher, a Stop belongs to the turn that drafted; a later Reject's marker is its own
  void Promise.resolve(host.resumeRaiser(jobId, stepId, draft.raisedBy, draft.action))
    .then(() => host.mutateStep(jobId, stepId, (s) => replaceDraft(s, draftId, (d) =>
      !d.approvedAt && d.revising?.id === revise ? { ...d, revising: { id: revise, resumed: true } } : d)))
    .catch((e) => console.warn(`[work] marking draft ${draftId} resumed failed: ${(e as Error).message}`));
  return { ok: true };
}

function describeCalls(calls: PinnedCall[]): string {
  return calls.map((c, i) => c.label ?? c.tool?.name ?? `call ${i + 1}`).join(', ');
}

interface DraftLesson { action: string; outcome: string; lesson: string }

// Settle a draft nothing will run from: drop it, tell whoever raised it, and journal what it
// taught. Deny and skip-everything share every bit of the plumbing and differ only in the
// record they leave — who the lessons are about, and what they say — so the routing lives here
// once rather than in two copies that can drift on which raiser wakes how.
function settleDraftUnrun(
  host: DraftHost, jobId: string, stepId: string, draft: WriteDraft,
  record: { event: string; note: string; lessons: DraftLesson[] },
): DraftDecisionResult {
  host.mutateStep(jobId, stepId, (s) => {
    const dropped = { ...s, drafts: (s.drafts ?? []).filter((d) => d.id !== draft.id), updatedAt: host.now() };
    return draft.raisedBy.kind === 'controller' ? releaseChangesAsked(dropped, [draft.action]) : dropped;
  });
  host.decisions?.decline(draftKey(jobId, stepId, draft.raisedBy), record.event, draft.requestedAt);
  host.appendStepEvent(jobId, stepId, 'user', record.event);

  if (draft.raisedBy.kind === 'dispatch') {
    // settleDispatch's own dispatch-done push is what wakes the controller — a live dispatch
    // never parks the PARENT step in gate_pending_approval, so the normal delivery path isn't
    // blocked here the way it is for a controller-raised draft. A second, redundant push would
    // just be a no-op inbox item nobody reads.
    host.settleDispatch(jobId, stepId, draft.raisedBy.dispatchId, record.note);
  } else if (draft.raisedBy.kind === 'controller') {
    host.notifyControllerDenied(jobId, stepId, record.note);
  } else {
    host.declineStep(jobId, stepId, record.note);
  }
  for (const l of record.lessons) host.journal(l.action, jobId, stepId, l.outcome, l.lesson);
  return { ok: true };
}

// Whoever CHOSE to run this action: the controller for a draft raised under it, the job's own
// orchestrator for a plain ActionStep.
function chooserOf(host: DraftHost, jobId: string, step: Step, draft: WriteDraft): string {
  if (draft.raisedBy.kind === 'step') return host.getJob(jobId)?.orchestratorAction ?? 'meta.orchestrate';
  return step.type === 'orchestrated' ? step.controller : draft.action;
}

// How many drafted calls the skip lesson quotes, and how much of each. Rationed against
// JournalStore's 400-char lesson cap. An 80-char excerpt reliably reaches the end of a reply's
// opening clause, which is where a concession ("You're correct, …") declares itself.
const MAX_PROPOSALS_QUOTED = 2;
const PROPOSAL_EXCERPT = 80;

// What the user was actually shown for one call. A drafted file body (the reply text, the issue
// description) beats the command referencing it: the command is boilerplate, the body is the
// thing they rejected.
function proposedText(c: PinnedCall): string {
  const body = Object.values(c.files ?? {}).join(' ')
    || (c.tool ? JSON.stringify(c.tool.args) : '')
    || c.bash
    || '';
  return body.replace(/\s+/g, ' ').trim();
}

// Spends most of the lesson's budget on WHAT was proposed, not just which ids it was proposed
// against. Ids alone — all this lesson used to carry — name nothing a later reader can
// generalise from, which is why nine recorded skips of agreeing PR replies taught nobody that
// the replies agreed.
function describeProposals(calls: PinnedCall[]): string {
  const quoted = calls.slice(0, MAX_PROPOSALS_QUOTED).map((c, i) => {
    const text = proposedText(c);
    const excerpt = text.length > PROPOSAL_EXCERPT ? `${text.slice(0, PROPOSAL_EXCERPT - 1)}…` : text;
    return `[${c.label ?? `call ${i + 1}`}] "${excerpt}"`;
  });
  const rest = calls.length - quoted.length;
  return [...quoted, ...(rest > 0 ? [`(+${rest} more)`] : [])].join(' | ');
}

// Every call in the submission carried the user's skip verdict. Unlike a deny, this is not a
// complaint about the action having been run at all — running it was right, the user simply
// wants none of what it proposed.
//
// The lesson goes to the action that DRAFTED the calls, under its own outcome, rather than to
// whoever chose to run it.
//
// A briefed draft gets a SECOND copy, to the briefer. A `step` raiser wrote its own payload out
// of its own judgment, so the drafting action owns it alone; a `controller` or `dispatch` raiser
// was handed the content and, in the strictest case, is forbidden from departing from it —
// `code.reply-pr-comments` posts `boundNote` verbatim and treats anything it adds as unapproved
// text. Filing that skip against the transcriber alone lands the evidence on the one participant
// that did not choose what was said.
function settleUnrun(
  host: DraftHost, jobId: string, stepId: string, step: Step, draft: WriteDraft,
  skipped: PinnedCall[],
): DraftDecisionResult {
  const which = describeCalls(skipped);
  const what = describeProposals(skipped);
  const briefer = draft.raisedBy.kind === 'step' ? undefined : chooserOf(host, jobId, step, draft);
  return settleDraftUnrun(host, jobId, stepId, draft, {
    event: `skipped every drafted call from ${draft.action}: ${which}`,
    note: `The user reviewed the drafted calls and chose to run none of them (${which}). `
      + 'Treat them as deliberately skipped, record them as such, and do not draft them again.',
    lessons: [
      {
        action: draft.action,
        outcome: 'skipped',
        lesson: `the user skipped all ${skipped.length} calls drafted here — running the action `
          + `was right, this payload wasn't. Proposed: ${what}`,
      },
      ...(!briefer || briefer === draft.action ? [] : [{
        action: briefer,
        outcome: 'skipped',
        lesson: `you ran ${draft.action} here and the user skipped every call it drafted from `
          + `your brief. Proposed: ${what}`,
      }]),
    ],
  });
}

// The reason is feedback on the DECISION to run this action now, not on the action's
// execution — so it routes to whoever chose it and journals against that chooser.
export function denyDraft(
  host: DraftHost, jobId: string, stepId: string, draftId: string, reason: string,
): DraftDecisionResult {
  const note = reason?.trim();
  if (!note) return { ok: false, reason: 'reason must be a non-empty string' };
  const step = host.getStep(jobId, stepId);
  if (!step) return { ok: false, reason: `no step ${stepId} on job ${jobId}`, status: 404 };
  // See acceptDraft's comment: for an ActionStep this is the ONLY thing stopping a stale Deny
  // click from declining (and journaling against the orchestrator) a step that already failed
  // for an unrelated reason — declineStep would set `state:'declined'` on top of `.failure`.
  if (isTerminal(step)) return { ok: false, reason: 'step is already terminal', status: 409 };
  const lookup = findPendingDraft(step, draftId, stepId);
  if (!lookup.found) return lookup.result;
  const draft = lookup.draft;

  host.noteVerdict?.(jobId, stepId, { feedbackText: note, stale: isStale(host, jobId, stepId, draft) });
  return settleDraftUnrun(host, jobId, stepId, draft, {
    event: `denied ${draft.action}: ${note}`,
    note: draft.raisedBy.kind === 'dispatch' ? `denied: ${note}` : note,
    lessons: [{
      action: chooserOf(host, jobId, step, draft),
      outcome: 'denied',
      lesson: `${draft.action} was run here and the user denied its write: ${note}`,
    }],
  });
}
