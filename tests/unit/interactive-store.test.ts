import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InteractiveStore } from '../../src/session/interactive-store.js';
import { dbFor } from './helpers/scratch-db.js';

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'interactive-'));
}

describe('InteractiveStore', () => {
  it('reports false for an unknown session and for undefined', () => {
    const s = new InteractiveStore();
    expect(s.isInteractive('nope')).toBe(false);
    expect(s.isInteractive(undefined)).toBe(false);
  });

  it('survives a restart — the whole reason it is persisted', () => {
    const dir = tmpDir();
    new InteractiveStore(dbFor(dir)).set('s1', true);
    expect(new InteractiveStore(dbFor(dir)).isInteractive('s1')).toBe(true);
  });

  it('clearing a session persists the clear', () => {
    const dir = tmpDir();
    const a = new InteractiveStore(dbFor(dir));
    a.set('s1', true);
    a.set('s1', false);
    expect(new InteractiveStore(dbFor(dir)).isInteractive('s1')).toBe(false);
  });
});
