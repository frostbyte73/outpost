// Settings view-model: pure functions deriving the sections-column nav shape
// and each detail card's rows from raw store/API data. No DOM, no layout —
// shared by the desktop Settings surface today and the mobile "More > Settings"
// pushed screens in P3 (D2).

import { KEYMAP_COMMANDS, DEFAULT_BINDINGS } from '../state/keymap-commands.js';
import { relPast } from '../utils/formatting.js';

export const SETTINGS_SECTIONS = [
  {
    label: 'Appearance',
    items: [
      { key: 'theme', label: 'Theme', icon: '◐' },
      { key: 'density', label: 'Density', icon: '▤' },
    ],
  },
  {
    label: 'Runtime',
    items: [
      { key: 'model-defaults', label: 'Model defaults', icon: '◇' },
      { key: 'editor', label: 'External editor', icon: '✎' },
      { key: 'permissions', label: 'Permissions', icon: '◉' },
      { key: 'pre-approvals', label: 'Pre-approvals', icon: '✓' },
      { key: 'runtimes', label: 'Runtimes', icon: '✦' },
      { key: 'mcp', label: 'MCP connections', icon: '◈' },
      { key: 'notifications', label: 'Notifications', icon: '✉' },
      { key: 'projects', label: 'Projects', icon: '▣' },
      { key: 'pr-reviews', label: 'PR reviews', icon: '⇄' },
      { key: 'improver', label: 'Improver', icon: '↻' },
    ],
  },
  {
    label: 'Daemon',
    items: [
      { key: 'backends', label: 'Backends', icon: '⧉' },
      { key: 'tailscale', label: 'Tailscale', icon: '⬡' },
      { key: 'updates', label: 'Updates', icon: '⇡' },
      { key: 'health', label: 'Health & logs', icon: '◔' },
      { key: 'advanced', label: 'Advanced', icon: '⚙' },
    ],
  },
  {
    label: 'Hotkeys',
    desktopOnly: true,
    items: [
      { key: 'hotkeys', label: 'Keyboard shortcuts', icon: '⌨' },
    ],
  },
];

// `warnFlags` is `{ [sectionKey]: boolean }` — 'mcp' (an unreachable MCP server) and
// 'permissions' (an unresolved denial waiting on a verdict) today, computed by the caller from
// grants store state so this stays a pure function of already-derived booleans.
export function settingsSections(warnFlags = {}, desktop = true) {
  return SETTINGS_SECTIONS
    .filter((group) => desktop || !group.desktopOnly)
    .map((group) => ({
      ...group,
      items: group.items.map((item) => ({ ...item, warn: !!warnFlags[item.key] })),
    }));
}

const MCP_LABEL = { ok: 'Connected', configured: 'Configured (stdio)', unreachable: 'Unreachable' };
const MCP_TONE = { ok: 'ok', configured: 'ok', unreachable: 'danger' };

// Warn this far ahead of an expiry, so a lapse is something you re-authorize on your own
// schedule rather than discover from a job failing mid-step.
const MCP_EXPIRY_WARN_MS = 2 * 24 * 60 * 60 * 1000;

// A server with no refresh token cannot renew itself, so every expiry is a manual login. One
// WITH a refresh token renews silently and its access-token expiry is not worth a badge.
function credentialNote(cred, now) {
  if (!cred) return null;
  if (!cred.hasAccessToken) return { label: 'Not authorized', tone: 'danger', due: true };
  if (cred.expiresAt === undefined) return null;
  const ms = cred.expiresAt - now;
  if (ms <= 0) return { label: 'Expired', tone: 'danger', due: true };
  if (cred.hasRefreshToken) return null;
  const hours = Math.round(ms / 3600000);
  const label = hours < 48 ? `Expires in ${hours}h` : `Expires in ${Math.round(hours / 24)}d`;
  return { label, tone: ms < MCP_EXPIRY_WARN_MS ? 'warn' : 'ok', due: ms < MCP_EXPIRY_WARN_MS };
}

export function mcpServerRows(servers = [], now = Date.now()) {
  return [...servers]
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
    .map((s) => {
      const note = credentialNote(s.credential, now);
      return {
        name: s.name,
        transport: s.transport,
        status: s.status,
        statusLabel: MCP_LABEL[s.status] ?? s.status,
        tone: MCP_TONE[s.status] ?? 'warn',
        // Only an OAuth server has a grant to renew: stdio carries creds in its env and a
        // header-authenticated server carries a token, so offering either a login would be a
        // button that cannot help.
        canReauth: s.auth === 'oauth',
        authNote: s.auth === 'header' ? 'token header' : s.auth === 'stdio' ? 'env credentials' : null,
        credentialLabel: note?.label ?? null,
        credentialTone: note?.tone ?? null,
        needsAttention: !!note?.due,
      };
    });
}

export function mcpNeedsAttention(servers = [], now = Date.now()) {
  return mcpServerRows(servers, now).some((r) => r.needsAttention);
}

// Claude Code's own sign-in. A recorded failure outranks a `loggedIn` of true, because that
// flag reports only that a credential is stored — the case this whole panel exists for is a
// stored credential the server has stopped honouring.
export function claudeAccountRow(auth) {
  if (!auth) return null;
  const account = auth.account ?? {};
  const failed = !!auth.failedSince;
  const title = account.email || (account.loggedIn ? 'Signed in' : 'Not signed in');
  const sub = [account.orgName, account.subscriptionType, account.authMethod].filter(Boolean).join(' · ');
  if (failed) {
    return {
      title, sub: sub || null, tone: 'danger', statusLabel: 'Needs re-authorizing',
      needsAttention: true, failedSince: auth.failedSince,
      note: 'A session failed to authenticate. Sessions will keep failing until you sign in again.',
    };
  }
  // A probe that couldn't run says nothing about the account, so it must not read as a lapse.
  if (account.error) {
    return {
      title: 'Account state unknown', sub: null, tone: 'warn', statusLabel: 'Unknown',
      needsAttention: false, failedSince: null,
      note: `Could not read it from the CLI: ${account.error}`,
    };
  }
  if (!account.loggedIn) {
    return {
      title, sub: sub || null, tone: 'danger', statusLabel: 'Signed out',
      needsAttention: true, failedSince: null,
      note: 'No usable credential — nothing can spawn a session until you sign in.',
    };
  }
  return { title, sub: sub || null, tone: 'ok', statusLabel: 'Signed in', needsAttention: false, failedSince: null, note: null };
}

const NOT_INSTALLED_HINT = {
  codex: 'The codex CLI is not on the daemon\'s PATH.',
  cursor: 'The Cursor CLI (agent) is not on the daemon\'s PATH.',
};

// One row of the Runtimes page for a runtime other than Claude (whose row is claudeAccountRow's).
// A signed-out runtime is not a failure the way Claude is: nothing else depends on it, so it
// reads as a prompt to sign in, never as danger.
export function runtimeRow(rt) {
  const acp = rt.kind === 'acp';
  const command = rt.command ? [rt.command, ...(rt.args ?? [])].join(' ') : null;
  const row = {
    id: rt.id,
    label: rt.label,
    kind: rt.kind,
    canLogin: !!rt.canLogin && rt.available,
    removable: acp,
    flow: rt.flow ?? null,
  };
  if (!rt.available) {
    return {
      ...row, tone: 'warn', statusLabel: 'Not installed',
      sub: acp ? `\`${rt.command}\` is not on the daemon's PATH.` : NOT_INSTALLED_HINT[rt.kind] ?? null,
    };
  }
  if (!rt.canLogin) {
    return { ...row, tone: 'ok', statusLabel: 'Installed', sub: command, note: 'Sign in with the agent\'s own CLI on the daemon host — Outpost can\'t drive its login.' };
  }
  const account = rt.account;
  if (!account || account.error) {
    return { ...row, tone: 'warn', statusLabel: 'Unknown', sub: account?.error ?? null, signedIn: false };
  }
  if (!account.loggedIn) return { ...row, tone: 'warn', statusLabel: 'Signed out', sub: null, signedIn: false };
  return { ...row, tone: 'ok', statusLabel: 'Signed in', sub: account.detail ?? null, signedIn: true };
}

const CONNECTOR_LABEL = {
  connected: 'Connected',
  'needs-auth': 'Needs authorization',
  pending: 'Pending approval',
  error: 'Unreachable',
  missing: 'Not listed',
};
const CONNECTOR_TONE = { connected: 'ok', 'needs-auth': 'danger', pending: 'warn', error: 'danger', missing: 'warn' };

// claude.ai connectors. `relevant` is the ones connected now or previously — the default view,
// because the ~20 never touched are noise next to the handful actions actually depend on.
export function mcpConnectorRows(connectors = [], { showAll = false } = {}) {
  const rows = connectors.map((c) => ({
    name: c.name,
    // The "claude.ai " prefix is on every row; repeating it in each title is pure noise.
    label: c.name.startsWith('claude.ai ') ? c.name.slice('claude.ai '.length) : c.name,
    status: c.status,
    statusLabel: CONNECTOR_LABEL[c.status] ?? c.status,
    tone: CONNECTOR_TONE[c.status] ?? 'warn',
    relevant: !!c.relevant,
    needsAttention: c.status === 'needs-auth' && !!c.relevant,
  }));
  return showAll ? rows : rows.filter((r) => r.relevant);
}

export function mcpConnectorsHidden(connectors = []) {
  return connectors.filter((c) => !c.relevant).length;
}

const HOTKEY_SURFACE_ORDER = ['shell', 'session', 'palette', 'diff', 'cockpit'];
const HOTKEY_SURFACE_LABELS = { shell: 'Shell', session: 'Session', palette: 'Palette', diff: 'Diff review', cockpit: 'Cockpit' };

// Pure grouping of the command catalog + user overrides into per-surface row
// groups for the Hotkeys settings page. No DOM.
export function hotkeyRows(overrides = {}) {
  return HOTKEY_SURFACE_ORDER.map((surface) => ({
    surface,
    surfaceLabel: HOTKEY_SURFACE_LABELS[surface] ?? surface,
    rows: KEYMAP_COMMANDS
      .filter((c) => c.surface === surface)
      .map((c) => {
        const binding = overrides[c.id] ?? DEFAULT_BINDINGS[c.id];
        return {
          id: c.id,
          label: c.label,
          description: c.description,
          binding,
          isDefault: binding === DEFAULT_BINDINGS[c.id],
        };
      }),
  }));
}

function share(n, of) {
  return of ? `${n} of ${of} (${Math.round((n / of) * 100)}%)` : '—';
}

// The shadow-eval tally from GET /api/evals/agreement, as label/value pairs.
export function improverAgreementRows(a) {
  if (!a) return [];
  return [
    ['Evals run', String(a.total)],
    ['Outcomes', `${a.byOutcome.pass} pass · ${a.byOutcome.fail} fail · ${a.byOutcome.inconclusive} inconclusive`],
    ['Agreed with you', share(a.agreed, a.reviewed)],
    ['Passes you rejected', String(a.falsePasses)],
    ['Fails you approved', String(a.falseFails)],
    ['Spent', `$${a.spentUsd.toFixed(2)}`],
  ];
}

// Note under a setting the daemon owns: null once its own daemon has answered.
export function daemonPrefsNote({ loaded, err }) {
  if (loaded) return null;
  return err ? `Couldn't reach this daemon: ${err}` : 'Loading from this daemon…';
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// One-line summary of GET /api/update for the Updates section.
export function updateStatusLine(s) {
  if (!s) return 'Loading…';
  if (s.phase === 'checking') return 'Checking for updates…';
  if (s.phase === 'applying') return 'Pulling the latest main…';
  if (s.hostUpdatePending) {
    return s.waitingOn
      ? `Session host update — queue paused, waiting on ${plural(s.waitingOn, 'running task')}`
      : 'Session host update — restarting…';
  }
  if (s.phase === 'restart-pending') {
    if (!s.supervised) return `Updated to ${s.current} — restart Outpost to apply`;
    return s.waitingOn
      ? `Updated to ${s.current} — restart queued behind ${plural(s.waitingOn, 'running task')}`
      : `Updated to ${s.current} — restarting…`;
  }
  if (s.error) return s.error;
  if (s.checkedAt == null) return 'Not checked yet';
  if (s.blocked) return `Can't update: ${s.blocked}`;
  if (s.behind > 0) return `${plural(s.behind, 'commit')} behind — ${s.latestSubject}`;
  return 'Up to date';
}

// ── Backends ────────────────────────────────────────────────────────────

const ORIGIN_EXAMPLE = 'https://work-laptop.tail1234.ts.net';

export function parseBackendOrigin(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { error: `Enter an origin, e.g. ${ORIGIN_EXAMPLE}` };
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return { error: `Not a valid origin, e.g. ${ORIGIN_EXAMPLE}` };
  }
  if (url.protocol !== 'https:') return { error: 'Use an https:// origin. Outpost daemons serve the tailnet over https.' };
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    return { error: `Use just the origin, e.g. ${ORIGIN_EXAMPLE}` };
  }
  return { origin: url.origin };
}

const CONN_LABEL = { connected: ['Connected', 'ok'], failed: ['Offline', 'danger'] };

// connById maps each backend id to its conn snapshot ({ notify, lastSeenAt }).
export function backendRows(list, connById, now = Date.now()) {
  return list.map((b) => {
    const c = connById[b.id] ?? {};
    const [stateLabel, tone] = CONN_LABEL[c.notify] ?? ['Connecting', 'warn'];
    // lastSeenAt lives only in memory, so its absence says nothing about before this page loaded.
    const lastSeenLabel = c.notify !== 'connected' && c.lastSeenAt ? `Last seen ${relPast(c.lastSeenAt, now)}` : null;
    return { id: b.id, name: b.name, origin: b.origin, serving: b.serving, removable: !b.serving, stateLabel, tone, lastSeenLabel };
  });
}

export function peerOriginHint(servingOrigin) {
  return {
    envLine: `OUTPOST_PEER_ORIGINS=${servingOrigin}`,
    restart: 'launchctl kickstart -k gui/$UID/local.outpost.$USER',
  };
}
