import type { ActionStep } from '../work/work-types.js';
import { CONCERNS } from './concerns.js';
import { emptyMap, parseMap, type ProjectMap } from './map-model.js';
import { queryMap, type MapQuery } from './map-query.js';
import {
  applyProjectDraft, finalizeProjectOutput, folderPrefix, parseProjectOutput,
  type DraftInput, type Folder, type ProjectModelSpec, type ProjectOutput,
} from './project-draft.js';

// Where a project-model action's step meets the draft model: which project and milestone it is for,
// what it revises, and what its Approve or headless output resolves with.

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MILESTONE = /^M\d+$/;

export function projectTarget(step: ActionStep): { slug: string; milestone?: string } | string {
  const slug = step.inputs?.slug;
  if (typeof slug !== 'string' || !SLUG.test(slug)) return 'this project step needs inputs.slug in kebab-case';
  const milestone = step.inputs?.milestone;
  if (milestone === undefined) return { slug };
  if (typeof milestone !== 'string' || !MILESTONE.test(milestone)) return 'inputs.milestone must look like M3';
  return { slug, milestone };
}

// This attempt's newest draft, else the draft the last reset carried over — a reset revises, it
// doesn't restart (docs/design/conversational-steps.md D5).
export function draftToRevise(step: ActionStep): ProjectOutput | undefined {
  const own = parseProjectOutput(step.authorDraft?.output);
  if (own) return own;
  const last = [...(step.attempts ?? [])].reverse().find((a) => a.lastDraft)?.lastDraft;
  return parseProjectOutput(last);
}

export interface ProjectDraftResult { output: ProjectOutput; ids: Record<string, string> }

// The folder a step builds on: the newest approved copy, and any files it starts with beyond it.
export interface ProjectBase { base: Folder; seed: Folder }

export function buildProjectDraft(
  spec: ProjectModelSpec, step: ActionStep, { base, seed }: ProjectBase, input: DraftInput, revise: ProjectOutput | undefined,
): ProjectDraftResult {
  const target = projectTarget(step);
  if (typeof target === 'string') throw new Error(target);
  const r = applyProjectDraft({ spec, slug: target.slug, ...(target.milestone ? { milestone: target.milestone } : {}), base, seed, previous: revise, input, catalog: CONCERNS });
  if ('error' in r) throw new Error(r.error);
  return r;
}

/** The output the user's Approve resolves the step with, or why it can't be approved yet. */
export function approvedProjectOutput(step: ActionStep, output: string): { output: string } | { refusal: string } {
  const parsed = parseProjectOutput(output);
  if (!parsed) return { refusal: 'the draft is not a project draft' };
  const target = projectTarget(step);
  const r = finalizeProjectOutput(parsed, typeof target === 'string' ? undefined : target.milestone);
  return 'refusal' in r ? r : { output: JSON.stringify(r.output) };
}

/** A headless project step's submit_step_output: its ops and files, materialised like a draft. */
export function headlessProjectOutput(spec: ProjectModelSpec, step: ActionStep, base: ProjectBase, raw: unknown): string {
  let input: DraftInput;
  try { input = typeof raw === 'string' ? JSON.parse(raw) as DraftInput : (raw as DraftInput); } catch { throw new Error('output must be a JSON object string'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('output must be a JSON object string');
  const { output } = buildProjectDraft(spec, step, base, input, undefined);
  // Anything else the action reports (findings, a verdict) rides along beside the materialised files.
  const extra = Object.fromEntries(Object.entries(input).filter(([k]) => !['ops', 'files', 'removeFiles', 'summary', 'slug'].includes(k)));
  return JSON.stringify({ ...extra, ...output });
}

function mapIn(files: ReadonlyMap<string, string> | Array<{ path: string; content: string }>, slug: string): ProjectMap {
  const text = Array.isArray(files) ? files.find((f) => f.path === `${folderPrefix(slug)}map.json`)?.content : files.get('map.json');
  if (text === undefined) return emptyMap(slug);
  const parsed = parseMap(text);
  if ('error' in parsed) throw new Error(`map.json: ${parsed.error}`);
  return parsed.map;
}

/** Answers query_project_map for a step: its newest draft over the base, and the base itself. */
export function queryProjectStep(spec: ProjectModelSpec, step: ActionStep, folder: ProjectBase, q: MapQuery): unknown {
  const target = projectTarget(step);
  if (typeof target === 'string') throw new Error(target);
  const { output } = buildProjectDraft(spec, step, folder, {}, draftToRevise(step));
  const baseMap = mapIn(folder.base, target.slug);
  const prefix = folderPrefix(target.slug);
  const current = new Map(folder.base);
  for (const f of output.files) if (f.path.startsWith(prefix)) current.set(f.path.slice(prefix.length), f.content);
  return queryMap(q, { map: mapIn(current, target.slug), base: baseMap, folder: current, catalog: CONCERNS, warnings: output.warnings });
}
