import { tmpdir } from 'node:os';
import { query, type ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import { sdkExecutable } from './bin.js';

export interface ClaudeModel {
  value: string;
  displayName: string;
  description: string;
  // What an alias (`opus`) points at today; the CLI re-resolves it at every spawn, so a cached
  // list only makes this label stale, never the session's model.
  resolvedModel?: string;
}

// The value reaches the CLI as `--model <value>`, so this is what stops argv-flag smuggling
// through the WS `?model=` param. Shape only: the account's list changes under us, and an
// unknown id fails loudly at spawn rather than silently falling back to the default.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,99}$/;

export function isModelId(v: string): boolean {
  return MODEL_ID.test(v);
}

const LOOKUP_TIMEOUT_MS = 30_000;

// Nothing is sent to the model: the prompt stream never yields, and the query is closed
// (killing the CLI) as soon as the init handshake answers supportedModels().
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

  constructor(private readonly lookup: () => Promise<ModelInfo[]> = querySupportedModels) {}

  // Concurrent callers share one lookup; a failure isn't cached, so the next call retries.
  list(opts: { refresh?: boolean } = {}): Promise<ClaudeModel[]> {
    if (!this.cached || opts.refresh) {
      const p = this.lookup().then((models) => {
        // supportedModels() is the CLI's initialize reply verbatim; an older CLI omits the field.
        if (!Array.isArray(models)) throw new Error('the claude CLI reported no model list');
        return models;
      }).then((models) => models
        .filter((m) => isModelId(m.value))
        .map((m) => ({
          value: m.value, displayName: m.displayName, description: m.description,
          ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
        })));
      this.cached = p;
      p.catch(() => { if (this.cached === p) this.cached = null; });
    }
    return this.cached;
  }
}
