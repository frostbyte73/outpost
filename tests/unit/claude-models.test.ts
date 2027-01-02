import { describe, it, expect, vi } from 'vitest';
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeModelList, isModelId } from '../../src/runtime/claude/models.js';

const info = (value: string, displayName = value): ModelInfo => ({ value, displayName, description: '' });

describe('isModelId', () => {
  it('refuses anything that could read as a flag or smuggle argv', () => {
    for (const id of ['', '--model', '-p', 'opus --dangerously-skip-permissions', 'a/b', 'x'.repeat(101)]) {
      expect(isModelId(id), id).toBe(false);
    }
  });
});

describe('ClaudeModelList', () => {
  it('shares one lookup between callers until refreshed', async () => {
    const lookup = vi.fn(async () => [info('opus', 'Opus 5.5'), info('claude-mythos-5-2', 'Mythos 5.2')]);
    const list = new ClaudeModelList(lookup);
    const [a, b] = await Promise.all([list.list(), list.list()]);
    expect(a.map((m) => m.value)).toEqual(['opus', 'claude-mythos-5-2']);
    expect(b).toBe(a);
    expect(lookup).toHaveBeenCalledTimes(1);
    await Promise.all([list.list({ refresh: true }), list.list({ refresh: true })]);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('retries after a failed lookup and keeps the last list through a failed refresh', async () => {
    const lookup = vi.fn()
      .mockRejectedValueOnce(new Error('no claude'))
      .mockResolvedValueOnce([info('sonnet')])
      .mockRejectedValueOnce(new Error('timed out'));
    const list = new ClaudeModelList(lookup);
    await expect(list.list()).rejects.toThrow('no claude');
    expect((await list.list()).map((m) => m.value)).toEqual(['sonnet']);
    await expect(list.list({ refresh: true })).rejects.toThrow('timed out');
    expect((await list.list()).map((m) => m.value)).toEqual(['sonnet']);
    expect(lookup).toHaveBeenCalledTimes(3);
  });
});
