import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuntimePermissionGroups } from '../../src/permissions/permission-groups-loader.js';
import { PermissionConfigStore, permissionGroupsImport } from '../../src/storage/permission-config-store.js';
import { openScratchDb, runImports } from '../../src/db/store.js';
import type { PermissionGroupMap } from '../../src/actions/types.js';

const G = (bash: string[], mcp: string[] = []): PermissionGroupMap[string] => ({
  alwaysAllow: [], alwaysAllowBashPatterns: bash, alwaysAllowMcpPatterns: mcp, alwaysAllowPathPatterns: [],
});

function storeWith(live: PermissionGroupMap, seeded: PermissionGroupMap = {}): PermissionConfigStore {
  const store = new PermissionConfigStore();
  store.replaceGroups(live, seeded);
  return store;
}

describe('loadRuntimePermissionGroups', () => {
  it('seeds both the live set and the snapshot on a fresh install', () => {
    const store = new PermissionConfigStore();
    const currentDefault: PermissionGroupMap = { push: G(['^git push']) };
    const result = loadRuntimePermissionGroups(store, currentDefault);
    expect(result).toEqual(currentDefault);
    expect(store.groups('live')).toEqual(currentDefault);
    expect(store.groups('seeded')).toEqual(currentDefault);
  });

  it('a local addition survives a default change once the snapshot exists', () => {
    const originalDefault: PermissionGroupMap = { pull: G([], ['^mcp__github__get_']) };
    // The user hot-added a local MCP integration on top of the originally-seeded default.
    const store = storeWith({ pull: G([], ['^mcp__github__get_', '^mcp__livekit-docs__']) }, originalDefault);
    // The default template has since changed (a new bash rule appeared).
    const newDefault: PermissionGroupMap = { pull: G(['^kubectl get'], ['^mcp__github__get_']) };

    const result = loadRuntimePermissionGroups(store, newDefault);
    expect(result.pull!.alwaysAllowMcpPatterns).toContain('^mcp__livekit-docs__');
    expect(result.pull!.alwaysAllowBashPatterns).toContain('^kubectl get');
  });

  // The merge reconciled only the four pattern arrays, so `description` came straight off the
  // default and a description edited through PUT /api/permission-groups/:name silently reverted
  // at the next daemon boot — with the revision log still claiming the edit had been applied.
  it('a locally-edited description survives the next boot', () => {
    const originalDefault: PermissionGroupMap = { pull: { ...G(['^kubectl get']), description: 'shipped wording' } };
    const store = storeWith({ pull: { ...G(['^kubectl get']), description: "dc's wording" } }, originalDefault);

    const result = loadRuntimePermissionGroups(store, originalDefault);
    expect(result.pull!.description).toBe("dc's wording");
    // And it has to be in the store too, or the boot after this one reverts it.
    expect(store.groups('live').pull!.description).toBe("dc's wording");
  });

  it('an untouched description still tracks the default', () => {
    const originalDefault: PermissionGroupMap = { pull: { ...G([]), description: 'old wording' } };
    const store = storeWith(originalDefault, originalDefault);
    const newDefault: PermissionGroupMap = { pull: { ...G([]), description: 'reworded upstream' } };

    const result = loadRuntimePermissionGroups(store, newDefault);
    expect(result.pull!.description).toBe('reworded upstream');
  });

  it('drops a superseded default rule once the snapshot exists', () => {
    const originalDefault: PermissionGroupMap = { edit: G(['^(yarn|pnpm)(\\s|$)']) };
    // Live still carries the old draft rule verbatim — no local addition on top.
    const store = storeWith(originalDefault, originalDefault);
    // Default has since replaced the rule with a narrower one.
    const newDefault: PermissionGroupMap = { edit: G(['^(yarn|pnpm) (install|run|test|add|remove)(\\s|$)']) };

    const result = loadRuntimePermissionGroups(store, newDefault);
    expect(result.edit!.alwaysAllowBashPatterns).toEqual(['^(yarn|pnpm) (install|run|test|add|remove)(\\s|$)']);
    expect(result.edit!.alwaysAllowBashPatterns).not.toContain('^(yarn|pnpm)(\\s|$)');
  });

  it('keeps unaccounted-for live rules and warns when no snapshot exists yet', () => {
    // Live has drifted from a default that never got a seeded snapshot written for it.
    const store = storeWith({ edit: G(['^(yarn|pnpm)(\\s|$)']) });
    const currentDefault: PermissionGroupMap = { edit: G(['^(yarn|pnpm) (install|run|test|add|remove)(\\s|$)']) };

    const warn = console.warn;
    const messages: string[] = [];
    console.warn = (msg: string) => { messages.push(msg); };
    let result: PermissionGroupMap;
    try {
      result = loadRuntimePermissionGroups(store, currentDefault);
    } finally {
      console.warn = warn;
    }

    expect(result.edit!.alwaysAllowBashPatterns).toContain('^(yarn|pnpm)(\\s|$)');
    expect(result.edit!.alwaysAllowBashPatterns).toContain('^(yarn|pnpm) (install|run|test|add|remove)(\\s|$)');
    expect(messages.some((m) => m.includes('^(yarn|pnpm)(\\s|$)'))).toBe(true);
  });

  it('writes the merged result back to the live set and the snapshot', () => {
    const store = storeWith({ push: G(['^git commit', '^gh pr merge local-draft']) }, { push: G(['^git commit']) });
    const newDefault: PermissionGroupMap = { push: G(['^git commit', '^gh workflow run']) };

    const result = loadRuntimePermissionGroups(store, newDefault);

    expect(store.groups('live')).toEqual(result);
    expect(store.groups('seeded')).toEqual(newDefault);
    expect(result.push!.alwaysAllowBashPatterns).toEqual(
      expect.arrayContaining(['^git commit', '^gh workflow run', '^gh pr merge local-draft']),
    );
  });

  it('does not duplicate a rule that is both a local addition and a newly-synced default entry', () => {
    // Live picked up `gh workflow run` locally (e.g. hand-synced) before the default caught up —
    // relative to `seeded`, it's a local addition.
    const store = storeWith({ push: G(['^git commit', '^gh workflow run']) }, { push: G(['^git commit']) });
    // The default has since caught up and now also contains the same rule.
    const newDefault: PermissionGroupMap = { push: G(['^git commit', '^gh workflow run']) };

    const result = loadRuntimePermissionGroups(store, newDefault);

    expect(result.push!.alwaysAllowBashPatterns).toEqual(['^git commit', '^gh workflow run']);
  });

  // --- CRITICAL 1: a group-editor removal must survive a restart ---

  it('a removal survives a restart when the default is unchanged', () => {
    const original: PermissionGroupMap = { read: G(['^ls', '^rg(\\s|$)']) };
    // The user deleted `^rg(\s|$)` via the group editor.
    const store = storeWith({ read: G(['^ls']) }, original);

    const result = loadRuntimePermissionGroups(store, original);

    expect(result.read!.alwaysAllowBashPatterns).toEqual(['^ls']);
    expect(store.groups('live').read!.alwaysAllowBashPatterns).toEqual(['^ls']);
  });

  it('a removal survives a restart where the default gained an unrelated rule', () => {
    const originalDefault: PermissionGroupMap = { read: G(['^ls', '^rg(\\s|$)']) };
    // The user deleted `^rg(\s|$)` via the group editor.
    const store = storeWith({ read: G(['^ls']) }, originalDefault);
    // Meanwhile the default gained a new, unrelated rule.
    const newDefault: PermissionGroupMap = { read: G(['^ls', '^rg(\\s|$)', '^grep(\\s|$)']) };

    const result = loadRuntimePermissionGroups(store, newDefault);

    expect(result.read!.alwaysAllowBashPatterns).toEqual(['^ls', '^grep(\\s|$)']);
    expect(result.read!.alwaysAllowBashPatterns).not.toContain('^rg(\\s|$)');
  });

  it('a removed rule that the default independently tightens yields only the tightened form', () => {
    const originalDefault: PermissionGroupMap = { edit: G(['^(yarn|pnpm)(\\s|$)']) };
    // The user deleted the loose rule outright (not just relying on the default to replace it).
    const store = storeWith({ edit: G([]) }, originalDefault);
    // The default has since replaced it with a narrower rule — a different string, so it is
    // not covered by the removal set, and lands anyway (see mergePermissionGroups header).
    const newDefault: PermissionGroupMap = { edit: G(['^(yarn|pnpm) (install|run|test|add|remove)(\\s|$)']) };

    const result = loadRuntimePermissionGroups(store, newDefault);

    expect(result.edit!.alwaysAllowBashPatterns).toEqual(['^(yarn|pnpm) (install|run|test|add|remove)(\\s|$)']);
  });

  // --- CRITICAL 2: the loader must lint local additions ---

  it('drops a write-shaped local addition into a non-gated group and warns', () => {
    // Hand-added to the legacy live file — never went through the PUT editor.
    const store = storeWith({ pull: G(['^gh pr merge']) }, { pull: G([]) });

    const warn = console.warn;
    const messages: string[] = [];
    console.warn = (msg: string) => { messages.push(msg); };
    let result: PermissionGroupMap;
    try {
      result = loadRuntimePermissionGroups(store, { pull: G([]) });
    } finally {
      console.warn = warn;
    }

    expect(result.pull!.alwaysAllowBashPatterns).not.toContain('^gh pr merge');
    expect(messages.some((m) => m.includes('pull') && m.includes('^gh pr merge'))).toBe(true);
  });

  it('keeps the same write-shaped rule when hand-added to the gated push group', () => {
    const store = storeWith({ push: G(['^gh pr merge']) }, { push: G([]) });

    const result = loadRuntimePermissionGroups(store, { push: G([]) });

    expect(result.push!.alwaysAllowBashPatterns).toContain('^gh pr merge');
  });

  it('drops an interpreter-shaped local addition even into the gated push group', () => {
    const store = storeWith({ push: G(['^node(\\s|$)']) }, { push: G([]) });

    const warn = console.warn;
    console.warn = () => {};
    let result: PermissionGroupMap;
    try {
      result = loadRuntimePermissionGroups(store, { push: G([]) });
    } finally {
      console.warn = warn;
    }

    expect(result.push!.alwaysAllowBashPatterns).not.toContain('^node(\\s|$)');
  });

  it('keeps a benign local addition like the livekit-docs MCP pattern', () => {
    const store = storeWith({ pull: G([], ['^mcp__github__get_', '^mcp__livekit-docs__']) }, { pull: G([], ['^mcp__github__get_']) });

    const result = loadRuntimePermissionGroups(store, { pull: G([], ['^mcp__github__get_']) });

    expect(result.pull!.alwaysAllowMcpPatterns).toContain('^mcp__livekit-docs__');
  });

  // An import that mislabels or drops the seeded rows would make the merge discard the user's changes.
  it('keeps local additions and removals from the imported legacy files through the first merge', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pgl-'));
    const live = join(dir, 'permission-groups.json');
    const seeded = join(dir, 'permission-groups.seeded.json');
    writeFileSync(seeded, JSON.stringify({ pull: G(['^bar']) }));
    writeFileSync(live, JSON.stringify({ pull: G(['^foo']) }));
    const db = openScratchDb();
    runImports(db, [permissionGroupsImport(live, seeded)]);
    const store = new PermissionConfigStore(db);
    const newDefault: PermissionGroupMap = { pull: G(['^bar', '^baz']) };

    loadRuntimePermissionGroups(store, newDefault);

    expect(store.groups('live').pull!.alwaysAllowBashPatterns).toEqual(['^baz', '^foo']);
    expect(store.groups('seeded')).toEqual(newDefault);
  });
});
