import { tmpdir } from 'node:os';
import { query, type ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import { sdkExecutable } from './bin.js';

export interface ClaudeModel {
  value: string;
  displayName: string;
  description: string;
  // What an alias points at today; the CLI re-resolves it at every spawn, so only this label can go stale
  resolvedModel?: string;
}

// Reaches the CLI as `--model <value>`, so this is what stops argv-flag smuggling; shape only, since the list changes under us
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,99}$/;

export function isModelId(v: string): boolean {
  return MODEL_ID.test(v);
}

const LOOKUP_TIMEOUT_MS = 30_000;

// The prompt stream never yields, so nothing reaches the model before close() kills the CLI
export async function querySupportedModels(timeoutMs = LOOKUP_TIMEOUT_MS): Promise<ModelInfo[]> {
  let release!: () => void;
  const idle = new Promise<void>((r) => { release = r; });
  const q = query({
    prompt: (async function* () { await idle; })(),
    options: { cwd: tmpdir(), settingSources: ['user'], ...sdkExecutable() },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out listing Claude models')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    release();
    q.close();
  }
}

export class ClaudeModelList {
  private cached: Promise<ClaudeModel[]> | null = null;
  private refreshing: Promise<ClaudeModel[]> | null = null;

  constructor(private readonly lookup: () => Promise<ModelInfo[]> = querySupportedModels) {}

  // Callers share one lookup, and only a success replaces the cache, so a failed refresh keeps the last list
  list(opts: { refresh?: boolean } = {}): Promise<ClaudeModel[]> {
    if (this.cached && !opts.refresh) return this.cached;
    if (this.refreshing) return this.refreshing;
    const p = this.lookup().then((models) => {
      // supportedModels() is the CLI's initialize reply verbatim; an older CLI omits the field.
      if (!Array.isArray(models)) throw new Error('the claude CLI reported no model list');
      return models
        .filter((m) => isModelId(m.value))
        .map((m) => ({
          value: m.value, displayName: m.displayName, description: m.description,
          ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
        }));
    });
    this.refreshing = p;
    // Registered before any caller's await, so the next caller never joins a lookup that has already settled
    const settle = () => { if (this.refreshing === p) this.refreshing = null; };
    p.then(() => { this.cached = p; settle(); }, settle);
    return p;
  }
}
