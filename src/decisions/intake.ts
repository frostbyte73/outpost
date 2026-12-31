import type { DraftFile } from '../projects/project-draft.js';
import { parseMap } from '../projects/map-model.js';
import type { PinnedCall } from '../work/write-draft.js';
import {
  anyOf, checkDecisionsOrThrow, DEFAULT_LIMITS, namedOrThrow, TRIAGE_LIMITS,
  type Carried, type Checked, type Limits, type Named, type Resolve,
} from './check.js';
import {
  callResolver, commentResolver, draftResolver, fileResolver, mapResolver, mapUntouched, mockupResolver, stepResolver, threadResolver,
} from './refs.js';
import type { DecisionStore, DraftKey, SequenceWithItems } from './store.js';

// Taken before the host stores the draft and saved after, so a refused submit or draft leaves no sequence behind

export const TRIAGE_ACTION = 'code.triage-pr-comments';

export const sentDecisions = (raw: unknown): unknown => (raw === undefined || (Array.isArray(raw) && raw.length === 0) ? undefined : raw);

export const sequenceRefusal = (action: string) => `${action} submits its drafts as decisions: send decisions[] with the draft.`;

export const limitsFor = (action: string): Limits => (action === TRIAGE_ACTION ? TRIAGE_LIMITS : DEFAULT_LIMITS);

export interface Refs { resolve: Resolve; carried?: Carried }

export const planRefs = (steps: unknown[]): Refs => ({ resolve: stepResolver(steps) });

export const gateRefs = (markdown: string, threads?: Parameters<typeof threadResolver>[0]): Refs =>
  ({ resolve: threads ? anyOf(draftResolver(markdown), threadResolver(threads)) : draftResolver(markdown) });

export const writeRefs = (calls: PinnedCall[]): Refs => ({ resolve: anyOf(callResolver(calls), commentResolver(calls)) });

export const authorRefs = (files: DraftFile[]): Refs => ({ resolve: fileResolver(files) });

// A project draft resolves against applyProjectDraft's output; extraFiles (the step's base) fill in paths the draft didn't write
export function projectRefs(d: { files: DraftFile[]; ops: unknown[]; ids: Record<string, string> }, extraFiles: DraftFile[] = []): Refs {
  const files = [...d.files, ...extraFiles.filter((f) => !d.files.some((g) => g.path === f.path))];
  const mapText = files.find((f) => f.path === 'map.json' || f.path.endsWith('/map.json'))?.content;
  const parsed = mapText === undefined ? undefined : parseMap(mapText);
  return {
    resolve: anyOf(fileResolver(files), mapResolver(d.ops, d.ids, parsed && 'map' in parsed ? parsed.map : undefined), mockupResolver(files)),
    carried: { decisions: [], unchanged: mapUntouched(d.ops, d.ids) },
  };
}

export interface DecisionArgs { decisions?: unknown; changed?: unknown; reworded?: unknown; stage?: unknown }

export interface Taken { key: DraftKey; stage: boolean; checked: Checked; named: Named }

export function createDecisionIntake(deps: { store: DecisionStore; decisionOf: (action: string) => 'sequence' | undefined }) {
  return {
    // Throws the refusal the authoring session reads; stores nothing
    take(p: { action: string; key: DraftKey; args: DecisionArgs; refs: () => Refs; carried?: Carried }): Taken | undefined {
      const sent = sentDecisions(p.args.decisions);
      const stage = p.args.stage === true;
      if (sent === undefined) {
        if (stage) throw new Error('stage: true needs decisions[]: a stage is accepted decision by decision.');
        if (deps.decisionOf(p.action) === 'sequence') throw new Error(sequenceRefusal(p.action));
        return undefined;
      }
      const refs = p.refs();
      const checked = checkDecisionsOrThrow(sent, refs.resolve, p.carried ?? refs.carried, limitsFor(p.action));
      return { key: p.key, stage, checked, named: namedOrThrow(p.args, checked.sent) };
    },
    save(t: Taken, draftVersion?: number): { sequence: SequenceWithItems; warnings: string[] } {
      const sequence = deps.store.save({ ...t.key, ...(draftVersion !== undefined ? { draftVersion } : {}), stage: t.stage, items: t.checked.items });
      return { sequence, warnings: t.checked.warnings };
    },
    settle: (key: DraftKey) => deps.store.resolve(key),
  };
}

export type DecisionIntake = ReturnType<typeof createDecisionIntake>;
