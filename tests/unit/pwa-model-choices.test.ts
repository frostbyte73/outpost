import { describe, it, expect } from 'vitest';
// @ts-expect-error — plain JS PWA module
import { BUILTIN_MODELS, modelChoices } from '../../src/pwa/utils/model-choices.js';

const account = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
  { value: 'claude-mythos-5-2', resolvedModel: 'claude-mythos-5-2', displayName: 'Mythos 5.2' },
];

describe('modelChoices', () => {
  it('puts aliases under latest and exact ids under pinned, leaving out default', () => {
    expect(modelChoices(account, 'default', { loaded: true })).toEqual({
      latest: [{ id: 'opus', label: 'Opus 5.5 (latest)' }],
      pinned: [{ id: 'claude-mythos-5-2', label: 'Mythos 5.2' }],
    });
  });

  it('treats every built-in as an alias', () => {
    const { latest, pinned } = modelChoices(BUILTIN_MODELS, 'default');
    expect(latest.map((c: { id: string }) => c.id)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect(pinned).toEqual([]);
  });

  it('keeps a saved id the list lacks, flagged unavailable only once the list has loaded', () => {
    expect(modelChoices(BUILTIN_MODELS, 'claude-mythos-5-2').pinned).toEqual([{ id: 'claude-mythos-5-2', label: 'claude-mythos-5-2' }]);
    expect(modelChoices(account, 'claude-opus-5-1', { loaded: true }).pinned.at(-1))
      .toEqual({ id: 'claude-opus-5-1', label: 'claude-opus-5-1 (unavailable)', unavailable: true });
  });
});
