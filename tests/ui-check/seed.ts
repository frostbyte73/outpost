import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StartDaemonOpts } from '../e2e/harness/daemon.js';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'e2e', 'fixtures');

export type SeedVariant = 'default' | 'empty' | 'long-text';

// Long enough to wrap twice at 1440, with one unbroken token that can only ellipsize or overflow.
const LONG_TITLE = 'Stop the mergeable flag flapping between UNKNOWN and MERGEABLE while CI reruns after a force-push, and keep the cockpit row from reordering every time the watcher polls the pull request again';
const LONG_TOKEN = `src/pwa/components/${'a'.repeat(60)}.js`;

// Enough content that list rows, a session and a gated step render instead of only empty
// states — modelled on cockpit-board.spec.ts's seed.
export function seedOpts(variant: SeedVariant = 'default'): { opts: StartDaemonOpts; cleanup: () => void } {
  // The daemon links its actions into $HOME/.claude/skills at boot; with the real HOME
  // that repoints the user's live skills at this throwaway runtime dir.
  const home = mkdtempSync(join(tmpdir(), 'outpost-ui-check-home-'));
  if (variant === 'empty') {
    return {
      opts: { fixturePath: join(FIXTURES, 'simple-text-response.jsonl'), localhostOnly: true, extraEnv: { HOME: home } },
      cleanup: () => rmSync(home, { recursive: true, force: true }),
    };
  }

  const repo = mkdtempSync(join(tmpdir(), 'outpost-ui-check-'));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'init']);

  // The fixture's own dates are older than the 7-day auto-archive window.
  const long = variant === 'long-text';
  let jsonl = readFileSync(join(FIXTURES, 'seeded-session.jsonl'), 'utf8')
    .replaceAll('2026-06-10T', `${new Date().toISOString().slice(0, 10)}T`);
  if (long) {
    jsonl = jsonl
      .replace('"summary":"Investigate flaky test"', `"summary":"${LONG_TITLE}"`)
      .replace('"content":"check the flaky test"', `"content":"${LONG_TITLE} in ${LONG_TOKEN}"`);
  }
  jsonl += seedFileRows(repo, long);
  const draft = long ? `## ${LONG_TITLE}\n\nUNKNOWN flaps in ${LONG_TOKEN}.\n` : '## Problem\n\nUNKNOWN flaps.\n';
  const now = Date.now();
  const job = {
    id: 'uic-job-1', source: 'manual', title: long ? LONG_TITLE : 'Stop mergeable flapping', description: long ? LONG_TITLE : '', state: 'executing',
    steps: [{
      id: 'uic-step-1', type: 'orchestrated', controller: 'code.orchestrate-pr', title: long ? `Fix the watcher in ${LONG_TOKEN}` : 'Fix the watcher', description: long ? LONG_TITLE : '',
      workspace: { kind: 'writable', repoCwd: repo, branch: 'outpost/uic-step-1' }, goal: 'g', inputs: {},
      phase: 'spec', state: 'gate_pending_approval',
      gate: { draft, question: 'Approve the spec?', requestedAt: now },
      artifacts: { spec: draft },
      sessionId: '66666666-6666-6666-6666-666666666666', dispatches: [], inbox: [], roundsSpent: 1, consecutiveSelfRounds: 0,
      createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };

  return {
    opts: {
      fixturePath: join(FIXTURES, 'simple-text-response.jsonl'),
      initialProjects: [{ cwd: repo, sessions: [{ id: '77777777-7777-7777-7777-777777777777', jsonl }] }],
      initialJobs: [job],
      localhostOnly: true,
      extraEnv: { HOME: home },
    },
    cleanup: () => {
      rmSync(repo, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const PLAN_MD = `# Watcher plan

The PR watcher wakes a controller only on a signal some ladder row can act on.

## Steps

- Read the mergeable flag after CI settles, not on every poll.
- Hold a flip to UNKNOWN for one poll before reporting it.
- Keep the cockpit row in place while the flag is unknown.

\`\`\`ts
if (prev === 'MERGEABLE' && next === 'UNKNOWN') return prev;
\`\`\`
`;

// A page with a local stylesheet and image the daemon inlines, and a remote image it leaves blocked.
const REPORT_HTML = `<!doctype html>
<html><head><title>Watcher report</title><link rel="stylesheet" href="report.css"></head>
<body><h1>Watcher report</h1><p>Mergeable flips per hour, before and after the fix.</p>
<img class="chart" src="chart.png" alt="chart"><img src="https://example.com/remote.png" alt="remote">
<table><tr><th>Run</th><th>Flips</th></tr><tr><td>before</td><td>14</td></tr><tr><td>after</td><td>0</td></tr></table>
</body></html>
`;
const REPORT_CSS = `body { font: 15px/1.5 Georgia, serif; background: #f6f1e7; color: #2b2b2b; margin: 24px; }
h1 { color: #7a2e1d; } .chart { width: 160px; height: 48px; background: #d9cdb4; display: block; }
table { border-collapse: collapse; } td, th { border: 1px solid #b9ad94; padding: 4px 12px; }
`;
const CHART_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// One page reading "Runbook", with a correct xref so every viewer opens it without repair.
function guidePdf(): Buffer {
  const text = 'BT /F1 24 Tf 72 720 Td (Runbook) Tj ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objs.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// Past the 10 MB window, so the viewer gates it, tails it and pages it.
function serverLog(): string {
  const line = (i: number) => `2026-12-28T10:00:00.000Z INFO req=${String(i).padStart(7, '0')} GET /api/sessions 200 12ms`;
  return Array.from({ length: 160_000 }, (_, i) => line(i + 1)).join('\n') + '\n';
}

// Completed file tool rows: a markdown Write, a Read from line 40, a Read of a file that no longer exists,
// an HTML page, a PDF and a large log.
function seedFileRows(repo: string, long: boolean): string {
  const plan = join(repo, 'docs', long ? `${'a'.repeat(60)}-plan.md` : 'plan.md');
  const watcher = join(repo, 'src', 'watcher.js');
  const report = join(repo, 'docs', 'report.html');
  const guide = join(repo, 'docs', 'guide.pdf');
  const log = join(repo, 'logs', 'server.log');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'logs'), { recursive: true });
  writeFileSync(plan, PLAN_MD);
  writeFileSync(watcher, Array.from({ length: 80 }, (_, i) => `const step${i + 1} = poll(${i + 1});`).join('\n') + '\n');
  writeFileSync(report, REPORT_HTML);
  writeFileSync(join(repo, 'docs', 'report.css'), REPORT_CSS);
  writeFileSync(join(repo, 'docs', 'chart.png'), Buffer.from(CHART_PNG, 'base64'));
  writeFileSync(guide, guidePdf());
  writeFileSync(log, serverLog());
  const at = `${new Date().toISOString().slice(0, 10)}T10:00:0`;
  const usage = { input_tokens: 5, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const call = (n: number, id: string, name: string, input: object) => ({
    type: 'assistant', timestamp: `${at}${n}Z`,
    message: { id: `msg_seed_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }], model: 'claude-opus-4-7', usage },
  });
  const result = (n: number, id: string) => ({
    type: 'user', timestamp: `${at}${n}Z`,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  });
  return [
    call(2, 'toolu_seed_w', 'Write', { file_path: plan, content: PLAN_MD }),
    result(3, 'toolu_seed_w'),
    call(4, 'toolu_seed_r', 'Read', { file_path: watcher, offset: 40, limit: 20 }),
    result(5, 'toolu_seed_r'),
    call(6, 'toolu_seed_gone', 'Read', { file_path: join(repo, 'notes', 'deleted.md') }),
    result(7, 'toolu_seed_gone'),
    // The page's stylesheet and image are inlined only from paths the session touched.
    call(8, 'toolu_seed_css', 'Read', { file_path: join(repo, 'docs', 'report.css') }),
    result(9, 'toolu_seed_css'),
    call(8, 'toolu_seed_png', 'Read', { file_path: join(repo, 'docs', 'chart.png') }),
    result(9, 'toolu_seed_png'),
    call(8, 'toolu_seed_html', 'Write', { file_path: report, content: REPORT_HTML }),
    result(9, 'toolu_seed_html'),
    call(8, 'toolu_seed_pdf', 'Read', { file_path: guide }),
    result(9, 'toolu_seed_pdf'),
    call(8, 'toolu_seed_log', 'Read', { file_path: log }),
    result(9, 'toolu_seed_log'),
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
}
