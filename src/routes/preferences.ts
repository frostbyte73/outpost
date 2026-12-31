import type { Server } from '../server.js';
import type { PreferencesStore } from '../storage/preferences-store.js';
import { isPlainObject, readJsonBody } from './util.js';
import { parsePreapprovals } from '../work/preapprovals.js';
import { isReviewerEntry } from '../git/pr-reviewers.js';

const PRESET_NAMES = ['gated', 'routine', 'personal'];

export interface PreferencesRoutesDeps {
  preferencesStore: PreferencesStore;
  notify: (msg: unknown) => void;
}

export function registerPreferencesRoutes(server: Server, deps: PreferencesRoutesDeps): void {
  const { preferencesStore, notify } = deps;

  server.route('GET', '/api/preferences', async (_req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(preferencesStore.get()));
  });

  server.route('PATCH', '/api/preferences', async (req, res) => {
    const body = await readJsonBody<Record<string, unknown>>(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.statusCode = 400;
      res.end('expected a JSON object');
      return;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'preapprovalDefaults')) {
      const pre = parsePreapprovals(body.preapprovalDefaults);
      if (!pre.ok) {
        res.statusCode = 400;
        res.end(pre.error);
        return;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'preapprovalPresets')) {
      const error = presetsError(body.preapprovalPresets);
      if (error) {
        res.statusCode = 400;
        res.end(error);
        return;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'planAutoApprove') && !isPlanAutoApprove(body.planAutoApprove)) {
      res.statusCode = 400;
      res.end('planAutoApprove must be an object of booleans: singlePr, prSplit');
      return;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'improverAutoApply') && typeof body.improverAutoApply !== 'boolean') {
      res.statusCode = 400;
      res.end('improverAutoApply must be a boolean');
      return;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'prReviewers')
      && !(Array.isArray(body.prReviewers) && body.prReviewers.every(isReviewerEntry))) {
      res.statusCode = 400;
      res.end('prReviewers must be a list of GitHub logins or org/team slugs');
      return;
    }
    const merged = preferencesStore.merge(body);
    // Other devices only need to hear about keys the daemon itself acts on —
    // launchConcurrency feeds the launch governor, so it must reach every tab live.
    if (Object.prototype.hasOwnProperty.call(body, 'launchConcurrency')) {
      notify({ type: 'launch_concurrency_changed', value: merged.launchConcurrency });
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(merged));
  });
}

function isPlanAutoApprove(raw: unknown): boolean {
  return isPlainObject(raw) && Object.entries(raw).every(([k, v]) => (k === 'singlePr' || k === 'prSplit') && typeof v === 'boolean');
}

function presetsError(raw: unknown): string | undefined {
  if (!isPlainObject(raw)) return 'preapprovalPresets must be an object';
  for (const [name, value] of Object.entries(raw)) {
    if (!PRESET_NAMES.includes(name)) return `unknown preapprovals preset ${JSON.stringify(name)}`;
    const pre = parsePreapprovals(value);
    if (!pre.ok) return `preapprovalPresets.${name}: ${pre.error}`;
  }
  return undefined;
}
