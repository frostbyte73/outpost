import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { BlobStore } from '../../src/storage/blob-store.js';

describe('BlobStore', () => {
  it('dedupes by content, refuses oversize, and prunes what nothing references', () => {
    const s = new BlobStore(openScratchDb(), 10);
    const a = s.put('hello')!;
    expect(s.put('hello')).toBe(a);
    expect(s.get(a)).toBe('hello');
    expect(s.put('x'.repeat(11))).toBeUndefined();
    const b = s.put('world')!;
    expect(s.prune(new Set([a]))).toBe(1);
    expect(s.get(b)).toBeUndefined();
    expect(s.get(a)).toBe('hello');
  });
});
