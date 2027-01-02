import { describe, it, expect, afterEach, vi } from 'vitest';
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeModelList, isModelId } from '../../src/runtime/claude/models.js';
import { Server } from '../../src/server.js';
import { registerRuntimesRoutes, type RuntimesRoutesDeps } from '../../src/routes/runtimes.js';
import { freePort } from '../e2e/harness/port.js';

const info = (value: string, displayName = value): ModelInfo => ({ value, displayName, description: '' });

describe('isModelId', () => {
  it('accepts aliases and exact ids', () => {
    for (const id of ['opus', 'claude-mythos-5-2', 'claude-haiku-4-5-20251001', 'claude-opus-5-5[1m]']) {
      expect(isModelId(id), id).toBe(true);
    }
  });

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
    await list.list({ refresh: true });
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('retries after a failed lookup instead of caching the failure', async () => {
    const lookup = vi.fn()
      .mockRejectedValueOnce(new Error('no claude'))
      .mockResolvedValueOnce([info('sonnet')]);
    const list = new ClaudeModelList(lookup);
    await expect(list.list()).rejects.toThrow('no claude');
    expect((await list.list()).map((m) => m.value)).toEqual(['sonnet']);
  });

  it('fails clearly when the CLI reports no list', async () => {
    const list = new ClaudeModelList(async () => undefined as unknown as ModelInfo[]);
    await expect(list.list()).rejects.toThrow('reported no model list');
  });

  it('drops a value the WS entry point would refuse', async () => {
    const list = new ClaudeModelList(async () => [info('opus'), info('--evil')]);
    expect((await list.list()).map((m) => m.value)).toEqual(['opus']);
  });
});

describe('GET /api/runtimes/claude/models', () => {
  let server: Server | undefined;
  afterEach(async () => { await server?.close(); server = undefined; });

  async function start(lookup: () => Promise<ModelInfo[]>) {
    const port = await freePort();
    server = new Server({ httpPort: port, heartbeatMs: 0 });
    registerRuntimesRoutes(server, { claudeModels: new ClaudeModelList(lookup) } as unknown as RuntimesRoutesDeps);
    await server.listen();
    return (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
  }

  it('returns the account list and re-queries on refresh=1', async () => {
    const lookup = vi.fn(async () => [
      { ...info('opus', 'Opus 5.5'), resolvedModel: 'claude-opus-5-5' },
      info('claude-mythos-5-2', 'Mythos 5.2'),
    ]);
    const get = await start(lookup);
    const res = await get('/api/runtimes/claude/models');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ models: [
      { value: 'opus', displayName: 'Opus 5.5', description: '', resolvedModel: 'claude-opus-5-5' },
      { value: 'claude-mythos-5-2', displayName: 'Mythos 5.2', description: '' },
    ] });
    await get('/api/runtimes/claude/models');
    expect(lookup).toHaveBeenCalledTimes(1);
    await get('/api/runtimes/claude/models?refresh=1');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('answers 502 when the lookup fails', async () => {
    const get = await start(async () => { throw new Error('timed out listing Claude models'); });
    const res = await get('/api/runtimes/claude/models');
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('timed out listing Claude models');
  });
});
