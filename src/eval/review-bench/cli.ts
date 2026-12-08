import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import permissionGroupsDefault from '../../../config/permission-groups.default.json' with { type: 'json' };
import type { PermissionGroupMap } from '../../actions/types.js';
import { collectCases, realCaseGit } from './cases.js';
import { claudeJudgeCatch } from './judge.js';
import { compare, formatSummary, summarize } from './report.js';
import { benchRoots, runCaseAttempt } from './review-run.js';
import { buildCandidate } from './sandbox.js';
import type { BenchCase, BenchRun, CaseAttempt, CasesFile } from './types.js';

const RUNTIME_DIR = process.env.OUTPOST_RUNTIME_DIR ?? join(homedir(), '.outpost');
const BENCH_DIR = join(RUNTIME_DIR, 'review-bench');
const CASES_PATH = join(BENCH_DIR, 'cases.json');
const RUNS_DIR = join(BENCH_DIR, 'runs');

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

function loadCases(): CasesFile {
  if (!existsSync(CASES_PATH)) throw new Error(`no cases yet — run \`npm run eval:review -- collect\` first`);
  return readJson<CasesFile>(CASES_PATH);
}

// The daemon's live groups sit in the main checkout's gitignored config, not this worktree's.
function livePermissionGroups(): PermissionGroupMap {
  const here = dirname(new URL(import.meta.url).pathname);
  const common = execFileSync('git', ['-C', here, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const live = join(dirname(common), 'config', 'permission-groups.json');
  return existsSync(live) ? readJson<PermissionGroupMap>(live) : (permissionGroupsDefault as PermissionGroupMap);
}

async function collect(rebuild: boolean): Promise<void> {
  const existing = !rebuild && existsSync(CASES_PATH) ? readJson<CasesFile>(CASES_PATH) : undefined;
  const file = await collectCases({
    jobsDir: join(RUNTIME_DIR, 'jobs'), git: realCaseGit, livekitHome: process.env.LIVEKIT_HOME ?? join(homedir(), 'livekit'),
    ...(existing ? { existing } : {}),
  });
  writeJsonAtomic(CASES_PATH, file);
  const byRepo = new Map<string, number>();
  for (const c of file.cases) byRepo.set(c.repo, (byRepo.get(c.repo) ?? 0) + 1);
  console.log(`${file.cases.length} cases  (${[...byRepo].map(([r, n]) => `${r} ${n}`).join(', ')})  → ${CASES_PATH}`);
  const reasons = new Map<string, string[]>();
  for (const d of file.dropped) {
    const key = d.reason.replace(/[0-9a-f]{40}/, '<sha>').replace(/^duplicate of .*/, 'duplicate');
    reasons.set(key, [...(reasons.get(key) ?? []), d.id]);
  }
  console.log(`${file.dropped.length} dropped`);
  for (const [reason, ids] of reasons) console.log(`  ${ids.length}  ${reason}`);
}

function selectCases(all: BenchCase[], filter: string | undefined): BenchCase[] {
  if (!filter) return all;
  const want = new Set(filter.split(',').map((s) => s.trim()).filter(Boolean));
  return all.filter((c) => want.has(c.id) || want.has(c.repo));
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

async function run(v: Record<string, string | boolean | undefined>): Promise<void> {
  const skill = v.skill as string | undefined;
  if (!skill) throw new Error('--skill <path to SKILL.md> is required');
  const cases = selectCases(loadCases().cases, v.cases as string | undefined);
  if (!cases.length) throw new Error('no cases match --cases');
  const label = (v.label as string | undefined) ?? 'run';
  const repeat = Number(v.repeat ?? 1);
  // Outside the runtime dir, which the reviewer may not read, and per run so two runs never collide.
  const scratchRoot = mkdtempSync(join(tmpdir(), 'review-bench-'));
  const candidate = buildCandidate(resolve(skill), join(scratchRoot, '_candidate'));
  const model = (v.model as string | undefined) ?? 'opus';
  const benchRun: BenchRun = { id: `${stamp(new Date())}-${label}`, label, skillSha: candidate.skillSha, model, startedAt: Date.now(), attempts: [] };
  const runPath = join(RUNS_DIR, `${benchRun.id}.json`);
  const opts = {
    candidate, permissionGroups: livePermissionGroups(), ...benchRoots(RUNTIME_DIR), scratchRoot, model,
    budgetUsd: Number(v.budget ?? 3), timeoutMs: Number(v['timeout-min'] ?? 15) * 60_000, judge: claudeJudgeCatch(),
  };
  const jobs = Array.from({ length: repeat }, (_, r) => cases.map((c) => ({ c, attempt: r + 1 }))).flat();
  console.log(`${benchRun.id}: ${jobs.length} attempts over ${cases.length} cases → ${runPath}`);
  let done = 0;
  await pool(jobs, Number(v.concurrency ?? 3), async ({ c, attempt }) => {
    const a: CaseAttempt = await runCaseAttempt(c, attempt, opts);
    benchRun.attempts.push(a);
    writeJsonAtomic(runPath, benchRun);
    done += 1;
    const verdict = a.status === 'ok' ? (a.verdict!.caught ? 'caught' : 'missed') : `error: ${a.error}`;
    console.log(`  [${done}/${jobs.length}] ${c.repo} ${c.id} #${attempt} ${verdict} ($${a.costUsd.toFixed(2)})`);
  });
  benchRun.endedAt = Date.now();
  writeJsonAtomic(runPath, benchRun);
  rmSync(scratchRoot, { recursive: true, force: true });
  console.log(`\n${formatSummary(benchRun, summarize(benchRun, cases))}`);
}

function report(ids: string[]): void {
  if (!ids.length) throw new Error('report <runId> [<runId>]');
  const cases = loadCases().cases;
  const byId = new Map(cases.map((c) => [c.id, c]));
  const runs = ids.map((id) => readJson<BenchRun>(join(RUNS_DIR, `${id.replace(/\.json$/, '')}.json`)));
  for (const r of runs) console.log(`${formatSummary(r, summarize(r, cases))}\n`);
  if (runs.length < 2) return;
  const [a, b] = runs as [BenchRun, BenchRun];
  const { flippedToCaught, flippedToMissed } = compare(a, b);
  const reason = (r: BenchRun, id: string) => r.attempts.filter((x) => x.caseId === id && x.verdict).map((x) => x.verdict!.reason).join(' | ');
  for (const [title, ids2] of [[`missed → caught in ${b.label}`, flippedToCaught], [`caught → missed in ${b.label}`, flippedToMissed]] as const) {
    console.log(`${title}: ${ids2.length}`);
    for (const id of ids2) console.log(`  ${byId.get(id)?.repo ?? '?'} ${byId.get(id)?.bug.title ?? id}\n    ${a.label}: ${reason(a, id)}\n    ${b.label}: ${reason(b, id)}`);
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      rebuild: { type: 'boolean' }, skill: { type: 'string' }, label: { type: 'string' }, cases: { type: 'string' },
      repeat: { type: 'string' }, concurrency: { type: 'string' }, budget: { type: 'string' }, 'timeout-min': { type: 'string' },
      model: { type: 'string' },
    },
  });
  const [cmd, ...rest] = positionals;
  if (cmd === 'collect') return collect(values.rebuild === true);
  if (cmd === 'run') return run(values);
  if (cmd === 'report') return report(rest);
  throw new Error('usage: eval:review collect [--rebuild] | run --skill <path> [--label] [--cases] [--repeat] [--concurrency] [--budget] [--timeout-min] [--model] | report <runId> [<runId>]');
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
