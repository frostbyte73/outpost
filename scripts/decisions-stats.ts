import { parseArgs } from 'node:util';
import type { DraftStatsRow, SummaryRow } from '../src/decisions/stats.js';

// npm run decisions:stats -- [--job <id>] [--action <name>] [--days <n>] [--summary] [--json]

const { values: o } = parseArgs({
  options: {
    job: { type: 'string' }, action: { type: 'string' }, days: { type: 'string' },
    summary: { type: 'boolean' }, json: { type: 'boolean' },
  },
});

const port = process.env.OUTPOST_HTTP_PORT || '8080';
if (!process.env.OUTPOST_API_URL && port === '0') {
  console.error('OUTPOST_HTTP_PORT=0 turns off the loopback listener: set OUTPOST_API_URL');
  process.exit(1);
}
const base = process.env.OUTPOST_API_URL ?? `http://127.0.0.1:${port}`;
const q = new URLSearchParams();
if (o.job) q.set('jobId', o.job);
if (o.action) q.set('action', o.action);
if (o.days) q.set('days', o.days);
if (o.summary) q.set('summary', '1');
const url = `${base}/api/decisions/stats?${q}`;

function duration(s: number | null): string {
  if (s === null) return '—';
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60}m`;
}

function rowLine(r: DraftStatsRow): string {
  const tags = [r.sequence ? '' : ' (single)', r.self_approved ? ' (self-approved)' : ''].join('');
  const end = r.resolved_s === null ? r.outcome : `${r.outcome} in ${duration(r.resolved_s)} (yours ${duration(r.your_s)})`;
  const counts = `${r.items} decision${r.items === 1 ? '' : 's'}  ${r.accepted} accepted · ${r.rejects} rejected · ${r.asks} asks`;
  return `${r.action}  ${r.kind}${tags}  ${counts}  ${end}`;
}

function summaryLines(s: SummaryRow): string[] {
  return [
    s.action,
    `  sequences ${s.sequences}, median ${duration(s.sequence_median_s)} (yours ${duration(s.sequence_yours_median_s)})`,
    `  single drafts ${s.single}, median ${duration(s.single_median_s)} (yours ${duration(s.single_yours_median_s)})`,
    ...(s.ratio !== null ? [`  ratio ${s.ratio}`] : []),
    ...(s.self_approved > 0 ? [`  self-approved ${s.self_approved}`] : []),
  ];
}

let res: Response;
try {
  res = await fetch(url);
} catch (e) {
  console.error(`cannot reach ${url}: ${(e as Error).message}. A daemon on another port needs OUTPOST_API_URL set`);
  process.exit(1);
}
const body = await res.text();
if (!res.ok) {
  console.error(`${res.status} ${body}`);
  process.exit(1);
}
if (o.json) {
  console.log(body);
} else {
  const data = JSON.parse(body) as { rows?: DraftStatsRow[]; summary?: SummaryRow[]; days?: number };
  const lines = data.summary ? [`last ${data.days} days`, ...data.summary.flatMap(summaryLines)] : (data.rows ?? []).map(rowLine);
  console.log(lines.length > 0 ? lines.join('\n') : 'no drafts');
}
