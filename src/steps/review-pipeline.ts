import type { Dispatch, OrchestratedStep, ReviewCandidate, ReviewStage, SeenCandidate } from '../work/work-types.js';

export const REVIEW_STAGE = 'code.review-stage';
// A review's burst: three finders and hygiene, then this many verifier batches at a time.
export const PIPELINE_MAX_INFLIGHT = 4;
const VERIFY_BATCH = 12;
const MAX_ATTEMPTS = 2;
const LIVE = new Set<Dispatch['status']>(['queued', 'running', 'awaiting_approval']);
const BLOCKING_KINDS = new Set(['crash', 'hang', 'leak', 'data-loss']);
const KINDS = new Set([...BLOCKING_KINDS, 'wrong-behavior', 'cosmetic']);
const VERDICTS = new Set(['confirmed', 'refuted', 'uncertain']);
const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'when', 'that', 'this', 'from', 'into', 'not', 'are', 'was',
  'its', 'can', 'but', 'has', 'have', 'will', 'does', 'out', 'off', 'via']);

export const ANGLES = {
  state: 'State, lifecycle & concurrency',
  callers: 'Callers & contracts',
  spec: 'Spec & whole change',
} as const;
export type Angle = keyof typeof ANGLES;

export type Candidate = Omit<ReviewCandidate, 'recheck'>;
export type VerifyItem = ReviewCandidate;
// parseVerifier guarantees introducedByDiff and impact on every `confirmed` verdict.
export interface Verdict {
  index: number;
  verdict: 'confirmed' | 'refuted' | 'uncertain';
  introducedByDiff?: boolean;
  impact?: 'breaks' | 'minor';
  kind?: 'crash' | 'hang' | 'leak' | 'data-loss' | 'wrong-behavior' | 'cosmetic';
  introducedByFix?: boolean;
  reason: string;
  evidence: string[];
}
export interface Issue { severity: 'error' | 'warn' | 'info'; file: string; line: number; comment: string }
interface ChangeMap { empty: boolean; files: string[]; map: string }

export interface ChildSpec {
  stage: ReviewStage;
  brief: string;
  inputs: Record<string, unknown>;
  attempts: number;
  retryOf?: string;
}
export type PipelineStep =
  | { kind: 'spawn'; children: ChildSpec[]; angles?: Angle[]; verify?: { items: VerifyItem[]; alreadyJudged: number } }
  | { kind: 'wait' }
  | { kind: 'finish'; output: string; seen: SeenCandidate[] }
  | { kind: 'fail'; reason: string };

function parseOutput(raw: string | undefined): unknown {
  if (!raw) return undefined;
  const text = raw.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
  try {
    let o: unknown = JSON.parse(text);
    if (typeof o === 'string') o = JSON.parse(o);
    return o;
  } catch {
    return undefined;
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const strs = (v: unknown): string[] => Array.isArray(v) ? v.filter(isStr) : [];

function parseMap(raw: string | undefined): ChangeMap | undefined {
  const o = parseOutput(raw) as Partial<ChangeMap> | undefined;
  if (!o || typeof o !== 'object' || typeof o.empty !== 'boolean') return undefined;
  return { empty: o.empty, files: strs(o.files), map: isStr(o.map) ? o.map : '' };
}

function parseFinder(raw: string | undefined): Candidate[] | undefined {
  const o = parseOutput(raw);
  if (!Array.isArray(o)) return undefined;
  return o.filter((c) => c && isStr(c.file) && isStr(c.title)).map((c) => ({
    file: c.file, line: Number(c.line) || 0, title: c.title,
    scenario: isStr(c.scenario) ? c.scenario : '', evidence: strs(c.evidence), introducedByDiff: c.introducedByDiff !== false,
  }));
}

function parseHygiene(raw: string | undefined): Issue[] | undefined {
  const o = parseOutput(raw) as { issues?: unknown } | undefined;
  if (!o || !Array.isArray(o.issues)) return undefined;
  return o.issues.filter((i): i is Issue =>
    i && ['error', 'warn', 'info'].includes(i.severity) && isStr(i.file) && isStr(i.comment))
    .map((i) => ({ ...i, line: Number(i.line) || 0 }));
}

function parseVerifier(raw: string | undefined): Verdict[] | undefined {
  const o = parseOutput(raw);
  if (!Array.isArray(o)) return undefined;
  return o.filter((v) => v && Number.isInteger(v.index) && VERDICTS.has(v.verdict)).map((v): Verdict => {
    const introducedByDiff = typeof v.introducedByDiff === 'boolean' ? v.introducedByDiff : undefined;
    const impact = v.impact === 'breaks' || v.impact === 'minor' ? v.impact : undefined;
    // A confirmation missing the fields severity is read from can't be ranked, so it ranks as unverified
    const verdict = v.verdict === 'confirmed' && (introducedByDiff === undefined || !impact) ? 'uncertain' : v.verdict;
    return {
      index: v.index, verdict, reason: isStr(v.reason) ? v.reason : '', evidence: strs(v.evidence),
      ...(introducedByDiff !== undefined ? { introducedByDiff } : {}),
      ...(impact ? { impact } : {}),
      ...(KINDS.has(v.kind) ? { kind: v.kind } : {}),
      ...(typeof v.introducedByFix === 'boolean' ? { introducedByFix: v.introducedByFix } : {}),
    };
  });
}

function normFile(file: string, root: string): string {
  const f = file.trim();
  const r = root.replace(/\/+$/, '');
  return (f.startsWith(`${r}/`) ? f.slice(r.length + 1) : f).replace(/^\.\//, '');
}

function titleTokens(title: string): Set<string> {
  return new Set(title.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w)));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}

type Located = Pick<Candidate, 'file' | 'line' | 'title'>;

// A strong title match survives a fix round shifting the lines; a weak one needs the lines close too.
export function sameDefect(a: Located, b: Located, root: string): boolean {
  if (normFile(a.file, root) !== normFile(b.file, root)) return false;
  const j = jaccard(titleTokens(a.title), titleTokens(b.title));
  return j >= 0.5 && (Math.abs(a.line - b.line) <= 5 || j >= 0.7);
}

export function dedupCandidates(byAngle: Candidate[][], root: string): Candidate[] {
  const out: Candidate[] = [];
  for (const c of byAngle.flat()) {
    const hit = out.find((o) => sameDefect(o, c, root));
    if (hit) hit.evidence = [...new Set([...hit.evidence, ...c.evidence])];
    else out.push({ ...c, evidence: [...c.evidence] });
  }
  return out;
}

export function matchSeen(c: Located, seen: SeenCandidate[], root: string): number {
  return seen.findIndex((s) => sameDefect(s, c, root));
}

export function mapSeverity(item: VerifyItem, v: Verdict | undefined, pass: number): { severity?: Issue['severity']; prefix: string; movedDown: boolean } {
  const none = { prefix: '', movedDown: false };
  // A confirmed error stays blocking until a verifier firmly says it is fixed
  if (item.recheck) {
    if (v?.verdict === 'refuted') return none;
    const prefix = v?.verdict === 'confirmed' ? 'Previously confirmed, still present:' : 'Unverified, previously confirmed:';
    return { severity: 'error', prefix, movedDown: false };
  }
  if (!v || v.verdict === 'uncertain') return { severity: 'warn', prefix: 'Unverified:', movedDown: false };
  if (v.verdict === 'refuted') return none;
  if (v.introducedByDiff === false) return { severity: 'info', prefix: 'Pre-existing:', movedDown: false };
  const breaks = v.impact === 'breaks';
  if (pass < 2) return { severity: breaks ? 'error' : 'warn', prefix: '', movedDown: false };
  const blocking = BLOCKING_KINDS.has(v.kind ?? '') || (breaks && v.introducedByFix === true);
  return { severity: blocking ? 'error' : 'warn', prefix: '', movedDown: breaks && !blocking };
}

type SlotState =
  | { kind: 'missing' }
  | { kind: 'live' }
  | { kind: 'ok'; d: Dispatch }
  | { kind: 'retry'; d: Dispatch }
  | { kind: 'spent' };

const slotKey = (d: Dispatch) => `${d.stage}:${String(d.inputs?.angle ?? d.inputs?.batch ?? '')}`;

function slotState(children: Dispatch[], key: string, parse: (raw: string | undefined) => unknown): SlotState {
  const last = children.filter((c) => slotKey(c) === key).sort((a, b) => a.attempts - b.attempts).at(-1);
  if (!last) return { kind: 'missing' };
  if (LIVE.has(last.status)) return { kind: 'live' };
  if (last.status === 'done' && parse(last.output) !== undefined) return { kind: 'ok', d: last };
  return last.status !== 'cancelled' && last.attempts < MAX_ATTEMPTS ? { kind: 'retry', d: last } : { kind: 'spent' };
}

interface Want { key: string; state: SlotState; spec: Omit<ChildSpec, 'attempts' | 'retryOf'> }

function want(children: Dispatch[], key: string, parse: (raw: string | undefined) => unknown, spec: Want['spec']): Want {
  return { key, state: slotState(children, key, parse), spec };
}

// Undefined once every wanted slot has settled.
function fanOut(wants: Want[], live: number): PipelineStep | undefined {
  const due = wants.filter((w) => w.state.kind === 'missing' || w.state.kind === 'retry');
  if (!due.length && !wants.some((w) => w.state.kind === 'live')) return undefined;
  const room = PIPELINE_MAX_INFLIGHT - live;
  if (!due.length || room <= 0) return { kind: 'wait' };
  return {
    kind: 'spawn',
    children: due.slice(0, room).map((w) => w.state.kind === 'retry'
      ? { ...w.spec, attempts: w.state.d.attempts + 1, retryOf: w.state.d.id }
      : { ...w.spec, attempts: 1 }),
  };
}

const brief = (pass: number, label: string, body: string) => `pass ${pass} · ${label}\n\n${body}`;

function childrenOf(step: OrchestratedStep, parentId: string): Dispatch[] {
  return step.dispatches.filter((d) => d.parentDispatchId === parentId);
}

function mapOf(step: OrchestratedStep, parentId: string): ChangeMap | undefined {
  const s = slotState(childrenOf(step, parentId), 'map:', parseMap);
  return s.kind === 'ok' ? parseMap(s.d.output) : undefined;
}

// From pass 2 the spec finder runs only when the fix round reached files the previous pass never saw.
function anglesFor(step: OrchestratedStep, parent: Dispatch, map: ChangeMap | undefined): Angle[] {
  if (parent.pipeline!.pass < 2) return ['state', 'callers', 'spec'];
  const idx = step.dispatches.indexOf(parent);
  const prev = step.dispatches.slice(0, idx).filter((d) => d.pipeline && d.status === 'done').at(-1);
  const prevFiles = prev && mapOf(step, prev.id)?.files;
  const reachesNew = !map || !prevFiles || map.files.some((f) => !prevFiles.includes(f));
  return reachesNew ? ['state', 'callers', 'spec'] : ['state', 'callers'];
}

export function nextPipelineStep(step: OrchestratedStep, parent: Dispatch): PipelineStep {
  const { pass, worktreePath, base } = parent.pipeline!;
  const children = childrenOf(step, parent.id);
  const live = children.filter((d) => LIVE.has(d.status)).length;
  const seen = step.reviewSeen ?? [];
  const notes: string[] = [];
  const common: Record<string, unknown> = {
    worktreePath, base, pass, controllerBrief: parent.brief,
    ...(parent.inputs?.context ? { context: parent.inputs.context } : {}),
    ...(parent.inputs?.diffRange ? { diffRange: parent.inputs.diffRange } : {}),
  };

  const mapWant = want(children, 'map:', parseMap, {
    stage: 'map', inputs: { ...common, stage: 'map' },
    brief: brief(pass, 'map', 'Write the change map for the diff; return {empty, files, map}.'),
  });
  const mapStep = fanOut([mapWant], live);
  if (mapStep) return mapStep;
  const map = mapWant.state.kind === 'ok' ? parseMap(mapWant.state.d.output) : undefined;
  if (map?.empty) {
    return { kind: 'fail', reason: 'the diff under review is empty, so the worktree path or range was wrong, not the code clean' };
  }
  if (!map) notes.push('the change map failed twice, so the finders ran without it');

  const frozen = parent.pipeline!.angles as Angle[] | undefined;
  const angles = frozen ?? anglesFor(step, parent, map);
  const alreadyJudged = seen.map(({ file, line, title, verdict, reason }) => ({ file, line, title, verdict, reason }));
  const finders = angles.map((angle) => want(children, `finder:${angle}`, parseFinder, {
    stage: 'finder',
    inputs: { ...common, stage: 'finder', angle, ...(map ? { map: map.map } : {}), alreadyJudged },
    brief: brief(pass, `finder · ${ANGLES[angle]}`, 'Trace beyond the diff from this angle; return the candidate array.'),
  }));
  const hygiene = want(children, 'hygiene:', parseHygiene, {
    stage: 'hygiene', inputs: { ...common, stage: 'hygiene' },
    brief: brief(pass, 'hygiene', 'Check the diff against the house style and test bar; return {issues}.'),
  });
  const fanStep = fanOut([...finders, hygiene], live);
  if (fanStep) return fanStep.kind === 'spawn' && !frozen ? { ...fanStep, angles } : fanStep;

  const okFinders = finders.filter((f) => f.state.kind === 'ok');
  const spentAngles = angles.filter((_, i) => finders[i]!.state.kind !== 'ok').map((a) => ANGLES[a]);
  if (pass < 2 ? okFinders.length < 2 : okFinders.length === 0) {
    return { kind: 'fail', reason: `review finders failed twice: ${spentAngles.join(', ')}` };
  }
  if (hygiene.state.kind !== 'ok') {
    return { kind: 'fail', reason: 'the hygiene pass failed twice, so the test bar and acceptance checks did not run' };
  }
  if (spentAngles.length) notes.push(`missing angle: ${spentAngles.join(', ')}`);

  const snapshot = parent.pipeline!.verify;
  const verify = snapshot ?? verifyItems(okFinders.map((f) => parseFinder((f.state as { d: Dispatch }).d.output)!), seen, worktreePath);
  const { items } = verify;
  const batches: VerifyItem[][] = [];
  for (let i = 0; i < items.length; i += VERIFY_BATCH) batches.push(items.slice(i, i + VERIFY_BATCH));

  const verifiers = batches.map((batch, b) => want(children, `verifier:${b}`, parseVerifier, {
    stage: 'verifier',
    inputs: { ...common, stage: 'verifier', batch: b, candidates: batch.map((c, index) => ({ index, ...c })) },
    brief: brief(pass, `verifier · batch ${b + 1}/${batches.length} (${batch.length} candidates)`,
      'Check every candidate against the code; return the verdict array.'),
  }));
  const verifyStep = fanOut(verifiers, live);
  if (verifyStep) return verifyStep.kind === 'spawn' && !snapshot ? { ...verifyStep, verify } : verifyStep;

  const verdicts: (Verdict | undefined)[] = [];
  verifiers.forEach((w, b) => {
    const parsed = w.state.kind === 'ok' ? parseVerifier(w.state.d.output)! : undefined;
    if (!parsed) notes.push(`verifier batch ${b + 1} failed twice, so its ${batches[b]!.length} candidates are uncertain`);
    batches[b]!.forEach((_, index) => verdicts.push(parsed?.find((v) => v.index === index)));
  });
  return assembleReview(step, pass, worktreePath, items, verdicts, parseHygiene((hygiene.state as { d: Dispatch }).d.output)!,
    notes, verify.alreadyJudged);
}

// New candidates not judged before, plus a recheck of every error a pass has confirmed.
function verifyItems(byAngle: Candidate[][], seen: SeenCandidate[], root: string): { items: VerifyItem[]; alreadyJudged: number } {
  const found = dedupCandidates(byAngle, root);
  const fresh = found.filter((c) => matchSeen(c, seen, root) < 0);
  const rechecks: VerifyItem[] = seen.filter((s) => s.verdict === 'confirmed' && s.severity === 'error')
    .map((s) => ({ file: s.file, line: s.line, title: s.title, scenario: s.reason, evidence: [], introducedByDiff: true, recheck: true }));
  return { items: [...fresh, ...rechecks], alreadyJudged: found.length - fresh.length };
}

export function assembleReview(
  step: OrchestratedStep, pass: number, root: string, items: VerifyItem[], verdicts: (Verdict | undefined)[],
  hygiene: Issue[], notes: string[], alreadyJudged: number,
): { kind: 'finish'; output: string; seen: SeenCandidate[] } {
  const seen = [...(step.reviewSeen ?? [])];
  const issues: Issue[] = [];
  const count = { confirmed: 0, refuted: 0, uncertain: 0 };
  let movedDown = 0;
  items.forEach((item, i) => {
    const v = verdicts[i];
    const verdict = v?.verdict ?? 'uncertain';
    count[verdict]++;
    const m = mapSeverity(item, v, pass);
    if (m.movedDown) movedDown++;
    const reason = v?.reason || item.scenario;
    if (m.severity) {
      const where = v?.evidence[0] ?? item.evidence[0] ?? `${item.file}:${item.line}`;
      issues.push({
        severity: m.severity, file: item.file, line: item.line,
        comment: `${m.prefix ? `${m.prefix} ` : ''}${item.title}: ${reason} (${where})`,
      });
    }
    const entry: SeenCandidate = {
      pass, file: normFile(item.file, root), line: item.line, title: item.title, verdict, reason,
      ...(m.severity ? { severity: m.severity } : {}),
    };
    // Only a firm answer moves a confirmed error; a flaky verifier must not quietly unblock it
    if (item.recheck && verdict === 'uncertain') return;
    const at = matchSeen(item, seen, root);
    if (at >= 0) seen[at] = entry;
    else seen.push(entry);
  });
  const parts = [`candidates ${items.length}: confirmed ${count.confirmed}, refuted ${count.refuted}, uncertain ${count.uncertain}; already judged ${alreadyJudged}`, ...notes];
  if (movedDown) parts.push(`${movedDown} findings moved to warn by the pass-${pass} rule`);
  return { kind: 'finish', output: JSON.stringify({ summary: parts.join('; '), issues: [...issues, ...hygiene] }), seen };
}
