// Review cost grows with the surface: Majula M5's PRs at ~700-2000 added lines each ran 6-23
// `code.review-diff` passes, and the planner's sizing prose didn't hold. The limits are the
// budget meta.orchestrate plans to, not a margin past it: a first cut at 1.5× (15 files, 1000
// lines) let a 960-line estimate through for a step that came in at ~1,100 lines and still ran
// nine passes.
export const PLAN_MAX_FILES = 10;
export const PLAN_MAX_LINES = 600;
// How far the measured diff may run past the plan's estimate before the miss is journaled.
export const ESTIMATE_SLACK = 1.25;
// Below this many extra lines a miss is noise, whatever the ratio.
const ESTIMATE_MIN_EXCESS = 100;

export interface Size { files: number; lines: number }

const PLAN_SIZE_RE = /^\s*size:\s*(\d[\d,]*)\s*files?\b[^\n]*?(\d[\d,]*)\s*lines?\b/i;

export function planSize(plan: string | undefined): Size | undefined {
  const m = plan ? PLAN_SIZE_RE.exec(plan) : null;
  const n = (v: string) => Number(v.replace(/,/g, ''));
  return m ? { files: n(m[1]!), lines: n(m[2]!) } : undefined;
}

// How far the measured diff may run past the limits before a new review pass is refused: a
// plan at the budget lands a little over it, and that overrun alone isn't worth a split.
export const DIFF_SLACK = 1.25;

export function diffOverLimit(size: Size): boolean {
  return size.files > PLAN_MAX_FILES * DIFF_SLACK || size.lines > PLAN_MAX_LINES * DIFF_SLACK;
}

export function planOverLimit(plan: string | undefined): boolean {
  const size = planSize(plan);
  return !!size && (size.files > PLAN_MAX_FILES || size.lines > PLAN_MAX_LINES);
}

// What the size line counts: hand-written code. Tests, fixtures, generated code, lockfiles and
// snapshots are left out, the same carve-outs meta.orchestrate's budget makes.
const NOT_HAND_WRITTEN = [
  /(^|\/)(tests?|__tests__|spec|e2e|fixtures?|__snapshots__|snapshots|generated|vendor|node_modules|dist|build)\//i,
  /(^|\/)[^/]*Tests?\//,
  /\.(test|spec)\.[^/]+$/i,
  /(Tests?|Spec|Fixtures?)\.[^/.]+$/,
  /\.(pb|pb\.go|pb\.swift|grpc\.swift|snap|lock|min\.js|svg|png|jpe?g|gif|pdf)$/i,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|Package\.resolved)$/,
  /_pb2?\.py$|_pb\.(ts|js)$/,
];

export function isHandWritten(path: string): boolean {
  return !NOT_HAND_WRITTEN.some((re) => re.test(path));
}

export function handWrittenSize(changes: ReadonlyArray<{ path: string; added: number }>): Size {
  const counted = changes.filter((c) => isHandWritten(c.path));
  return { files: counted.length, lines: counted.reduce((n, c) => n + c.added, 0) };
}

// The lesson to journal against `code.plan` when the measured diff ran well past its estimate,
// or undefined. It reaches the next plan round through `recentLessons`, and it is evidence
// `meta.improve-actions` can cite.
export function estimateMiss(estimate: Size, actual: Size): string | undefined {
  const over = (est: number, act: number, minExcess: number) => act > est * ESTIMATE_SLACK && act - est >= minExcess;
  const lines = over(estimate.lines, actual.lines, ESTIMATE_MIN_EXCESS);
  const files = over(estimate.files, actual.files, 2);
  if (!lines && !files) return undefined;
  return `The size line said ${estimate.files} files, ~${estimate.lines} lines; the implement round wrote `
    + `${actual.files} hand-written files, ${actual.lines} added lines. Count every file each task `
    + 'touches, including the wiring edits to existing ones, and the lines a sketch implies once written in full.';
}
