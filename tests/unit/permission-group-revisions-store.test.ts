import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { PermissionGroupRevisionsStore } from '../../src/storage/permission-group-revisions-store.js';

const G = (patterns: string[]) => ({
  description: 'd',
  alwaysAllow: [], alwaysAllowBashPatterns: patterns,
  alwaysAllowMcpPatterns: [], alwaysAllowPathPatterns: [],
});

function store() {
  let t = 1000;
  const db = openScratchDb();
  return { s: new PermissionGroupRevisionsStore(db, () => (t += 10)), db };
}

describe('PermissionGroupRevisionsStore', () => {
  it('records a revision and lists it newest first', () => {
    const { s } = store();
    s.record({ group: 'read', author: 'user', before: null, after: G(['^ls']) });
    s.record({ group: 'read', author: 'user', before: G(['^ls']), after: G(['^ls', '^sed']) });
    const list = s.list('read');
    expect(list).toHaveLength(2);
    expect(list[0]!.after.alwaysAllowBashPatterns).toEqual(['^ls', '^sed']);
    expect(list[1]!.before).toBeNull();
  });

  it('keeps groups separate', () => {
    const { s } = store();
    s.record({ group: 'read', author: 'user', before: null, after: G(['^ls']) });
    s.record({ group: 'pull', author: 'user', before: null, after: G(['^curl']) });
    expect(s.list('read')).toHaveLength(1);
    expect(s.list('pull')).toHaveLength(1);
  });

  it('survives a reload', () => {
    const { s, db } = store();
    const rec = s.record({ group: 'read', author: 'improver', before: null, after: G(['^ls']) });
    const reopened = new PermissionGroupRevisionsStore(db);
    expect(reopened.get(rec.id)?.author).toBe('improver');
    expect(reopened.list('read')).toHaveLength(1);
  });
});
