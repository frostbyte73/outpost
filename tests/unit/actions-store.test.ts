import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { ActionsStore } from '../../src/storage/actions-store.js';

describe('ActionsStore', () => {
  it('returns defaults for unknown action', () => {
    const s = new ActionsStore();
    expect(s.get('foo')).toEqual({
      allowlist: { alwaysAllow: [], alwaysAllowBashPatterns: [], alwaysAllowMcpPatterns: [], alwaysAllowPathPatterns: [] },
    });
  });

  it('persists allowlist rules across instances', () => {
    const db = openScratchDb();
    const s1 = new ActionsStore(db);
    // Any addable rule will do — the subject is persistence and dedupe. A whole-tool `Edit`
    // (what this used to say) is a write grant the lint now refuses at addRule.
    expect(s1.addRule('meta.orchestrate', 'tool', 'NotebookRead')).toBe(true);
    expect(s1.addRule('meta.orchestrate', 'tool', 'NotebookRead')).toBe(false);

    const s2 = new ActionsStore(db);
    const w = s2.get('meta.orchestrate');
    expect(w.allowlist.alwaysAllow).toContain('NotebookRead');
  });

  it('persists path rules across instances', () => {
    const db = openScratchDb();
    const s1 = new ActionsStore(db);
    expect(s1.addRule('meta.orchestrate', 'path', 'Write:^/tmp/')).toBe(true);

    const s2 = new ActionsStore(db);
    expect(s2.get('meta.orchestrate').allowlist.alwaysAllowPathPatterns).toContain('Write:^/tmp/');
  });

  it('deleteAction removes the entry', () => {
    const db = openScratchDb();
    const s = new ActionsStore(db);
    s.addRule('foo', 'tool', 'Read');
    expect(s.deleteAction('foo')).toBe(true);
    expect(s.deleteAction('foo')).toBe(false);
    expect(s.get('foo').allowlist.alwaysAllow).toEqual([]);
    expect(new ActionsStore(db).list()).toEqual({});
  });

  it('removeRule drops an exact value and persists', () => {
    const db = openScratchDb();
    const s1 = new ActionsStore(db);
    s1.addRule('foo', 'bash', '^ls ');
    s1.addRule('foo', 'bash', '^rg ');
    expect(s1.removeRule('foo', 'bash', '^ls ')).toBe(true);

    const s2 = new ActionsStore(db);
    expect(s2.get('foo').allowlist.alwaysAllowBashPatterns).toEqual(['^rg ']);
  });

  it('removeRule reports false for absent values, unknown actions and the wrong kind', () => {
    const s = new ActionsStore();
    s.addRule('foo', 'tool', 'Read');
    expect(s.removeRule('foo', 'tool', 'Write')).toBe(false);
    expect(s.removeRule('nope', 'tool', 'Read')).toBe(false);
    expect(s.removeRule('foo', 'bash', 'Read')).toBe(false);
    expect(s.get('foo').allowlist.alwaysAllow).toEqual(['Read']);
  });
});
