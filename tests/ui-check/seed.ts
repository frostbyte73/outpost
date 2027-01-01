import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StartDaemonOpts } from '../e2e/harness/daemon.js';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'e2e', 'fixtures');

// decisions-mockup: the decisions seed with a mockup in the project.plan draft, which the daemon renders for real
export type SeedVariant = 'default' | 'empty' | 'long-text' | 'decisions' | 'decisions-mockup';

export const DECISION_JOB = 'uic-job-dec';
export const DECISION_STEP = 'uic-step-dec';
export const DECISION_STATES = ['opened', 'accepted', 'reject-open', 'ask', 'reopened', 'staged', 'mockup', 'mockup-whole'] as const;
export const MOCKUP_STATES: readonly string[] = ['mockup', 'mockup-whole'];
// A plan, a gate or a write draft decided one decision at a time: opened, with its whole draft expanded, and every decision accepted
export const KIND_STATES = ['opened', 'whole', 'approvable'] as const;
export type DecisionState = (typeof DECISION_STATES)[number] | (typeof KIND_STATES)[number];
export type DecisionKind = 'author_draft' | 'plan' | 'gate' | 'write_draft';
export const DECISION_KINDS: readonly DecisionKind[] = ['author_draft', 'plan', 'gate', 'write_draft'];
// The gate kind decides the default seed's gated controller step
export const KIND_JOB: Record<DecisionKind, string> = { author_draft: 'uic-job-dec', plan: 'uic-job-dec-plan', gate: 'uic-job-1', write_draft: 'uic-job-dec-write' };
const KIND_STEP = { gate: 'uic-step-1', write_draft: 'uic-step-dec-write' };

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
      initialJobs: variant === 'decisions' || variant === 'decisions-mockup'
        ? [job, decisionJob(repo, now, variant === 'decisions-mockup'), planJob(now), writeJob(repo, now)] : [job],
      localhostOnly: true,
      // The throwaway HOME would hide the real Playwright browsers from the daemon's mockup renderer
      extraEnv: { HOME: home, ...(variant === 'decisions-mockup' ? { PLAYWRIGHT_BROWSERS_PATH: browsersPath() } : {}) },
    },
    cleanup: () => {
      rmSync(repo, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

// Playwright's own default cache for this platform, unless the caller already chose one
const browsersPath = () => process.env.PLAYWRIGHT_BROWSERS_PATH
  ?? (process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
    : process.platform === 'win32' ? join(process.env.LOCALAPPDATA ?? homedir(), 'ms-playwright')
      : join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright'));

const BRIEF_MD = `# Field notes

## Audience

Volunteer surveyors logging bird counts on a phone, often offline, one hand on binoculars.

## Appetite

Two weeks. Counting and sync only; no maps.
`;

const TOKENS_CSS = `:root { --ground: #f6f7f4; --ink: #1d2320; --mute: #5d6661; --line: #d5dad6; --accent: #2f6b4f; }
@media (prefers-color-scheme: dark) { :root { --ground: #141816; --ink: #e6ebe7; --mute: #9aa39e; --line: #2c332f; --accent: #6fb592; } }
`;

// Two states, so the crop shows that only the first match's state renders
const HOME_HTML = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="_tokens.css"><style>
body { margin: 0; font-family: system-ui, sans-serif; background: var(--ground); color: var(--ink); }
header, footer { padding: 16px 24px; color: var(--mute); border-bottom: 1px solid var(--line); }
footer { border-top: 1px solid var(--line); border-bottom: 0; }
.hero { margin: 24px; padding: 24px; border: 1px solid var(--line); border-radius: 8px; }
.hero h1 { margin: 0 0 16px; font-size: 24px; }
.tally { display: flex; align-items: center; justify-content: space-between; padding: 12px 0; border-top: 1px solid var(--line); font-size: 18px; }
.tally b { min-width: 48px; padding: 8px 16px; border-radius: 8px; background: var(--accent); color: var(--ground); text-align: center; }
.list { margin: 0 24px 24px; color: var(--mute); }
</style></head><body>
<header>Field notes · Reservoir north</header>
<section class="hero" data-state="counting"><h1>Today's count</h1>
<div class="tally"><span>Great crested grebe</span><b>12</b></div>
<div class="tally"><span>Tufted duck</span><b>31</b></div>
<div class="tally"><span>Coot</span><b>7</b></div></section>
<section class="hero" data-state="empty"><h1>No counts yet</h1><p>Tap a species to start today's count.</p></section>
<p class="list">Long press a species to correct its count. Counts sync when a signal returns.</p>
<footer>3 species · synced 08:14</footer>
</body></html>`;

function decisionJob(repo: string, now: number, mockup = false) {
  const draft = {
    summary: 'Brief and features for Field notes',
    files: [
      { path: 'docs/projects/field-notes/brief.md', content: BRIEF_MD },
      { path: 'docs/projects/field-notes/features.json', content: JSON.stringify({ features: [{ id: 'F1', category: 'core', description: 'Log a count offline', steps: ['open', 'tap +', 'sync later'] }] }) },
      ...(mockup ? [
        { path: 'docs/projects/field-notes/mockups/_tokens.css', content: TOKENS_CSS },
        { path: 'docs/projects/field-notes/mockups/S-home.html', content: HOME_HTML },
      ] : []),
    ],
    // The mockup route finds a draft's files by its slug
    ...(mockup ? { slug: 'field-notes' } : {}),
  };
  return {
    id: DECISION_JOB, source: 'manual', title: 'Plan Field notes', description: '', state: 'executing',
    steps: [{
      id: DECISION_STEP, type: 'action', action: 'project.plan', title: 'Plan the project', description: '',
      goal: 'g', inputs: {}, state: 'waiting', workspace: { kind: 'readonly', repoCwd: repo },
      sessionId: '77777777-7777-7777-7777-777777777777', conversational: true,
      authorDraft: { version: 2, output: JSON.stringify(draft), at: now },
      createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };
}

const DECISIONS = [
  { title: 'Offline first, sync when a signal returns', choice: 'Store every count on the phone and sync in the background once online.',
    alternatives: [{ option: 'Online only', whyNot: 'Surveyors are out of signal for most of a count.' }, { option: 'Manual export', whyNot: 'Counts get lost between the field and the desk.' }],
    reasoning: 'The brief puts surveyors offline with one free hand, so nothing can wait on the network.' },
  { title: 'Phone first, one-handed', choice: 'Design every screen for one thumb on a 375 px phone.',
    alternatives: [{ option: 'Tablet layout', whyNot: 'Nobody carries one into a hide.' }],
    reasoning: 'The audience holds binoculars in the other hand.' },
  { title: 'Counts are tallies, not forms', choice: 'Tapping a species adds one; a long press opens the count to correct it.',
    alternatives: [{ option: 'A form per sighting', whyNot: 'Too slow while a flock is in view.' }, { option: 'Voice entry', whyNot: 'Disturbs the birds and fails in wind.' }],
    reasoning: 'A survey is hundreds of quick increments; correction is rare and can cost a second gesture.' },
  { title: 'No maps in the first release', choice: 'Record the site by name and leave maps out.',
    noAlternative: 'The brief sets a two-week appetite and names maps as a no-go.',
    reasoning: 'Maps are the riskiest part of the stack and nothing in the first milestone needs them.' },
  { title: 'Species list ships with the app', choice: 'Bundle the regional checklist and update it with each release.',
    alternatives: [{ option: 'Fetch it on first launch', whyNot: 'First launch is often already in the field.' }],
    reasoning: 'Offline first applies to reference data too.' },
  { title: 'Conflicts keep both counts', choice: 'When two phones edit one count, keep both and ask at the desk.',
    alternatives: [{ option: 'Last write wins', whyNot: 'Silently drops a surveyor’s tally.' }],
    reasoning: 'Lost counts are the failure the brief is about.' },
];

// A six-decision project.plan sequence at decision 3, varied per state
export function decisionSnapshot(state: DecisionState) {
  const items = DECISIONS.map((d, i) => ({
    id: `d${i + 1}`, authorId: `dec-${i + 1}`, position: i + 1, version: 1, draftVersion: 2,
    ...d, dependsOn: i === 2 ? ['dec-2'] : [], renderAs: 'text',
    state: i < 2 ? 'accepted' : 'open',
    refs: i === 2 ? [{ ref: 'docs/projects/field-notes/brief.md#audience', path: 'docs/projects/field-notes/brief.md', line: 3, text: BRIEF_MD.split('\n').slice(2, 6).join('\n') }]
      : [{ ref: 'docs/projects/field-notes/brief.md#audience', path: 'docs/projects/field-notes/brief.md', line: 3 }],
  })) as Record<string, unknown>[];
  if (state === 'ask') items[2]!.lastMessageAt = Date.now() - 60_000;
  if (MOCKUP_STATES.includes(state)) {
    Object.assign(items[2]!, {
      title: 'Tallies sit in one card on the home screen', renderAs: 'mockup',
      choice: 'Today’s count is one card of species rows, each with its tally on the right under the thumb.',
      refs: [{ ref: 'mockup:docs/projects/field-notes/mockups/S-home.html#.hero', text: HOME_HTML.slice(HOME_HTML.indexOf('<section'), HOME_HTML.indexOf('</section>') + 10) }],
    });
  }
  if (state === 'reopened') {
    Object.assign(items[1]!, { state: 'rejected', stateReason: 'Tablets do come out at the reservoir sites.' });
    Object.assign(items[2]!, { state: 'reopened', stateReason: 'Reopened: it depends on decision 2, which you rejected.', mark: { kind: 'reopened', dependsOnPosition: 2 } });
    Object.assign(items[4]!, { state: 'reopened', stateReason: 'Changed without notice', mark: { kind: 'changed' } });
  }
  const sequence = {
    id: 'uic-seq-1', draftKind: 'author_draft', draftRef: `${DECISION_JOB}:${DECISION_STEP}`, stepId: DECISION_STEP, version: 2,
    stage: state === 'staged', busy: false, selfApproving: false, declined: false, currentItemId: 'd3', items,
  };
  return { asOf: Date.now(), sequences: [sequence] };
}

const PLAN_STEPS = [
  { title: 'Hold UNKNOWN for one poll in the watcher', action: 'code.orchestrate-pr' },
  { title: 'Keep the cockpit row in place while unknown', action: 'code.orchestrate-pr' },
  { title: 'Restart the daemon and watch a force-push', action: 'meta.session' },
];

function planJob(now: number) {
  return {
    id: KIND_JOB.plan, source: 'manual', title: 'Stop mergeable flapping', description: '', state: 'plan_pending_review',
    plan: { postedAt: now },
    steps: PLAN_STEPS.map((s, i) => ({
      id: `uic-step-plan-${i + 1}`, type: 'action', action: s.action, title: s.title, description: '', goal: s.title, inputs: {},
      state: 'pending', workspace: { kind: 'none' }, createdAt: now, updatedAt: now,
    })),
    createdAt: now, updatedAt: now,
  };
}

const WRITE_CALLS = [
  { id: 'c1', label: 'comment on OUT-12', bash: 'linear issue comment OUT-12 --body-file /tmp/outpost-out-12.md', files: { '/tmp/outpost-out-12.md': 'Shipped in #412: the watcher holds UNKNOWN for one poll.' } },
  { id: 'c2', label: 'move OUT-12 to Done', bash: 'linear issue update OUT-12 --state Done' },
];

function writeJob(repo: string, now: number) {
  return {
    id: KIND_JOB.write_draft, source: 'manual', title: 'Close out OUT-12', description: '', state: 'executing',
    steps: [{
      id: KIND_STEP.write_draft, type: 'orchestrated', controller: 'code.orchestrate-pr', title: 'Report the fix on the ticket', description: '',
      workspace: { kind: 'writable', repoCwd: repo, branch: 'outpost/uic-step-dec-write' }, goal: 'g', inputs: {},
      phase: 'pr_open', state: 'gate_pending_approval',
      drafts: [{ id: 'uic-wd-1', action: 'write.linear-comment', raisedBy: { kind: 'controller' }, summary: 'comment on OUT-12 and move it to Done', calls: WRITE_CALLS, requestedAt: now }],
      dispatches: [], inbox: [], roundsSpent: 3, consecutiveSelfRounds: 0, createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };
}

const KIND_DECISIONS: Record<Exclude<DecisionKind, 'author_draft'>, { title: string; choice: string; whyNot: string; refs: { ref: string; text?: string }[] }[]> = {
  plan: [
    { title: 'Fix the watcher before the cockpit', choice: 'Land the watcher change first; the cockpit step reads its new flag.', whyNot: 'One PR for both mixes a daemon change with a screen.', refs: [{ ref: 'step:1' }, { ref: 'step:2' }] },
    { title: 'No separate test step', choice: 'Each PR carries its own tests; no step runs the suite on its own.', whyNot: 'A test-only step would land after the code it checks.', refs: [{ ref: 'step:after-3' }] },
    { title: 'Check it by hand after a restart', choice: 'A meta.session step restarts the daemon and force-pushes a branch.', whyNot: 'A unit test can’t see a real GitHub poll.', refs: [{ ref: 'step:3' }] },
  ],
  gate: [
    { title: 'Name the problem as flapping', choice: 'The spec calls it flapping between UNKNOWN and MERGEABLE.', whyNot: 'Calling it a watcher bug hides that GitHub is the source.', refs: [{ ref: 'draft:#problem', text: '## Problem\n\nUNKNOWN flaps.' }] },
    { title: 'Hold one poll, not a timer', choice: 'Report a flip to UNKNOWN only when the next poll agrees.', whyNot: 'A timer adds a second clock to a loop that already polls.', refs: [{ ref: 'draft:#problem', text: '## Problem\n\nUNKNOWN flaps.' }] },
    { title: 'Keep the row where it is', choice: 'The cockpit row keeps its place while the flag is unknown.', whyNot: 'Reordering on every poll is the symptom users see.', refs: [{ ref: 'draft:', text: '## Problem\n\nUNKNOWN flaps.' }] },
  ],
  write_draft: [
    { title: 'Comment with the PR number', choice: 'The comment names #412 and what it changed.', whyNot: 'A bare "fixed" sends readers hunting for the change.', refs: [{ ref: 'call:1' }] },
    { title: 'Move the ticket to Done now', choice: 'Move OUT-12 to Done as soon as the comment posts.', whyNot: 'Leaving it In Review waits on a QA pass this ticket never had.', refs: [{ ref: 'call:2' }] },
  ],
};

// A sequence for the plan, gate or write draft at its second decision, or with every decision accepted
export function kindSnapshot(kind: Exclude<DecisionKind, 'author_draft'>, state: DecisionState) {
  const items = KIND_DECISIONS[kind].map((d, i) => ({
    id: `${kind}-d${i + 1}`, authorId: `${kind}-${i + 1}`, position: i + 1, version: 1, draftVersion: 1,
    title: d.title, choice: d.choice, alternatives: [{ option: 'The other way', whyNot: d.whyNot }],
    reasoning: d.whyNot, dependsOn: [], renderAs: 'text', refs: d.refs,
    state: state === 'approvable' || i === 0 ? 'accepted' : 'open',
  }));
  const sequence = {
    id: `uic-seq-${kind}`, draftKind: kind, version: 1, stage: false, busy: false, selfApproving: false, declined: false, items,
    ...(kind === 'plan' ? { draftRef: 'plan:0' } : { stepId: KIND_STEP[kind], draftRef: kind === 'gate' ? 'gate' : 'raiser:controller' }),
    ...(state === 'approvable' ? {} : { currentItemId: items[1]!.id }),
  };
  return { asOf: Date.now(), sequences: [sequence] };
}

export const DECISION_THREAD = [
  { id: 'm1', itemId: 'd3', role: 'you', text: 'Does a long press work with gloves on?', at: Date.now() - 120_000, status: 'sent' },
  { id: 'm2', itemId: 'd3', role: 'author', text: 'Mostly not with thick gloves. A small −1 under each tally would cover that without a second gesture.', at: Date.now() - 60_000 },
];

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
