import { join } from 'node:path';
import type { LegacyImport, OutpostDb } from '../db/store.js';
import { parsePreapprovals } from '../work/preapprovals.js';
import { isReviewerEntry } from '../git/pr-reviewers.js';
import type { Preapprovals } from '../work/work-types.js';
import type { PlanAutoApprove } from '../work/plan-auto-approve.js';

export type PreferencesBlob = Record<string, unknown>;

export type ReviewRequestedMode = 'off' | 'all' | 'scoped';

export interface PrReviewIntake {
  repos: string[];
  reviewRequested: ReviewRequestedMode;
  // Each an `owner` or `owner/repo`; only read when reviewRequested is 'scoped'
  reviewRequestedScopes: string[];
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SCOPE_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/;

function normalizedList(raw: unknown, re: RegExp): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw
    .filter((r): r is string => typeof r === 'string' && re.test(r.trim()))
    .map((r) => r.trim().toLowerCase()))];
}

// Schema-light client-preferences store synced across devices. The daemon does
// not enumerate individual preferences — it stores one opaque JSON value per
// top-level key. Per-key validation lives on the client.
export class PreferencesStore {
  private prefs: PreferencesBlob;

  constructor(private readonly db: OutpostDb) {
    this.prefs = Object.fromEntries(db.all<{ key: string; value: string }>('SELECT key, value FROM preferences')
      .map((r) => [r.key, JSON.parse(r.value)]));
  }

  get(): PreferencesBlob {
    return { ...this.prefs };
  }

  // Shallow-merges patch into the blob, persists, returns the merged result. An undefined value removes the key.
  merge(patch: PreferencesBlob): PreferencesBlob {
    this.db.write((tx) => {
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) tx.run('DELETE FROM preferences WHERE key = ?', [k]);
        else tx.run('INSERT INTO preferences (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [k, JSON.stringify(v)]);
      }
    });
    this.prefs = Object.fromEntries(Object.entries({ ...this.prefs, ...patch }).filter(([, v]) => v !== undefined));
    return this.get();
  }

  // Typed accessors for the preferences the daemon itself acts on (the token-launch
  // queue's concurrency; the editor the git view opens on this host) — everything else
  // stays opaque.
  getLaunchConcurrency(): number {
    const raw = (this.get() as { launchConcurrency?: unknown }).launchConcurrency;
    return Number.isInteger(raw) && (raw as number) >= 1 ? (raw as number) : 5;
  }

  // The user's pause on the job launch queue. Absent reads as running.
  getLaunchQueuePaused(): boolean {
    return (this.get() as { launchQueuePaused?: unknown }).launchQueuePaused === true;
  }

  // Set by an update that needs the session host restarted; the user's pause is launchQueuePaused.
  getUpdatePaused(): boolean {
    return (this.get() as { updatePaused?: unknown }).updatePaused === true;
  }

  // Written just before the daemon restarts the host, so the next attach knows the restart was planned.
  getHostRestartPlanned(): { version: string; at: number } | undefined {
    const raw = (this.get() as { hostRestartPlanned?: unknown }).hostRestartPlanned as { version?: unknown; at?: unknown } | undefined;
    return raw && typeof raw.version === 'string' && typeof raw.at === 'number' ? { version: raw.version, at: raw.at } : undefined;
  }

  // `!` in the composer runs whatever the user types with no allowlist and no approval card
  // (see session/shell-exec.ts), so it stays off until turned on in Settings > Permissions.
  // Absent reads as off — older stored preferences must not grant it.
  getShellCommandsEnabled(): boolean {
    return (this.get() as { shellCommands?: unknown }).shellCommands === true;
  }

  // Undefined rather than a default, so the fallback lives with the code that spawns it.
  getEditorCommand(): string | undefined {
    const raw = (this.get() as { editorCommand?: unknown }).editorCommand;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  }

  // Off unless opted into — which PRs get reviewed is entirely per-user
  getPrReviewIntake(): PrReviewIntake {
    const raw = (this.get() as { prReviewIntake?: unknown }).prReviewIntake;
    const o = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as { repos?: unknown; reviewRequested?: unknown; reviewRequestedScopes?: unknown }
      : {};
    // `true` is the stored shape from before scoping existed
    const reviewRequested: ReviewRequestedMode = o.reviewRequested === true || o.reviewRequested === 'all'
      ? 'all'
      : o.reviewRequested === 'scoped' ? 'scoped' : 'off';
    return {
      repos: normalizedList(o.repos, REPO_RE),
      reviewRequested,
      reviewRequestedScopes: normalizedList(o.reviewRequestedScopes, SCOPE_RE),
    };
  }

  getPrReviewers(): string[] {
    const raw = (this.get() as { prReviewers?: unknown }).prReviewers;
    return Array.isArray(raw) ? raw.filter(isReviewerEntry) : [];
  }

  // A passing improver eval rewrites SKILL.md with nobody looking, so absent reads as off.
  getImproverAutoApply(): boolean {
    return (this.get() as { improverAutoApply?: unknown }).improverAutoApply === true;
  }

  // The restart waits out every mid-turn session, so absent reads as on.
  getAutoUpdate(): boolean {
    return (this.get() as { autoUpdate?: unknown }).autoUpdate !== false;
  }

  // Settings-level pre-approvals under every job's own. Anything unparseable reads as gated.
  getPreapprovalDefaults(): Preapprovals | undefined {
    const parsed = parsePreapprovals((this.get() as { preapprovalDefaults?: unknown }).preapprovalDefaults);
    return parsed.ok ? parsed.value : undefined;
  }

  // Each one skips a plan click with nobody looking, so absent reads as off.
  getPlanAutoApprove(): PlanAutoApprove {
    const raw = (this.get() as { planAutoApprove?: unknown }).planAutoApprove;
    const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    return { singlePr: o.singlePr === true, prSplit: o.prSplit === true };
  }
}

// OR IGNORE: a value set after an earlier failed import is newer than the file's.
export function preferencesImport(runtimeDir: string): LegacyImport<PreferencesBlob> {
  const path = join(runtimeDir, 'preferences.json');
  return {
    store: 'preferences',
    files: [path],
    parse: (raw) => {
      const v = JSON.parse(raw.get(path)!) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('preferences.json is not a JSON object');
      return v as PreferencesBlob;
    },
    insert: (tx, blob) => {
      for (const [k, v] of Object.entries(blob)) {
        tx.run('INSERT OR IGNORE INTO preferences (key, value) VALUES (?, ?)', [k, JSON.stringify(v)]);
      }
    },
  };
}
