import { join } from 'node:path';
import { mergeMcpServers } from '../integrations/mcp-config.js';
import type { AcpAgentConfig } from '../runtime/acp/config.js';
import { AcpRuntime } from '../runtime/acp/runtime.js';
import { findOnPath } from '../runtime/bin.js';
import { ClaudeRuntime } from '../runtime/claude/runtime.js';
import { ClaudeTranscripts } from '../runtime/claude/transcripts.js';
import { codexVersion, resolveCodexBin } from '../runtime/codex/bin.js';
import { CodexRuntime } from '../runtime/codex/runtime.js';
import { cursorVersion, resolveCursorBin } from '../runtime/cursor/bin.js';
import { CursorRuntime } from '../runtime/cursor/runtime.js';
import { JsonlTranscripts } from '../runtime/jsonl-transcripts.js';
import type { AgentRuntime, RuntimeHost, RuntimeId } from '../runtime/types.js';
import type { BootValues, HookRuntime } from './protocol.js';

// Spawn frames carry the stored native id and the host always saves new ones as entries, so the store is never read here.
const NO_NATIVE_IDS = { read: () => null, write: () => {} };
// Turn text arrives already expanded: only the daemon holds the action registry.
const NO_ACTION_BODY = () => undefined;

// Runtimes as src/daemon.ts builds them, one per runtime and daemon boot, so a boot's sessions share an instance its hooks can reach.
export class HostRuntimes {
  private readonly cache = new Map<string, { rt: AgentRuntime; daemonAuth: string }>();
  // `--version` blocks for up to 10s, so each binary is probed once per host rather than once per daemon boot
  private readonly bins = new Map<string, string | null>();

  constructor(private readonly runtimeDir: string, private readonly host: () => RuntimeHost, private readonly mcpUrl: string) {}

  get(id: RuntimeId, boot: BootValues, acpAgent?: AcpAgentConfig): AgentRuntime {
    const key = JSON.stringify([id, boot, acpAgent ?? null]);
    let hit = this.cache.get(key);
    if (!hit) {
      hit = { rt: this.build(id, boot, acpAgent), daemonAuth: boot.daemon_auth };
      this.cache.set(key, hit);
    }
    return hit.rt;
  }

  forHook(runtime: HookRuntime, daemonAuth: string): CodexRuntime | CursorRuntime | undefined {
    for (const { rt, daemonAuth: auth } of this.cache.values()) {
      if (auth === daemonAuth && rt.id === runtime && (rt instanceof CodexRuntime || rt instanceof CursorRuntime)) return rt;
    }
    return undefined;
  }

  private build(id: RuntimeId, boot: BootValues, acpAgent?: AcpAgentConfig): AgentRuntime {
    // Each runtime adds the session's X-Outpost-Launch, so no agent holds a daemon boot's secret for MCP
    const daemonMcp = { outpost: { type: 'http' as const, url: this.mcpUrl, headers: {} } };
    const mcpServers = () => mergeMcpServers(daemonMcp);
    const transcripts = (name: string) => new JsonlTranscripts(join(this.runtimeDir, 'transcripts', name));
    const gated = {
      host: this.host,
      mcpServers,
      approvalTimeoutMs: boot.approval_timeout_ms,
      daemonAuthSecret: boot.daemon_auth,
      hookPort: boot.hook_port,
      nativeIds: NO_NATIVE_IDS,
      actionBody: NO_ACTION_BODY,
    };
    if (id === 'claude') {
      return new ClaudeRuntime({
        host: this.host,
        mcpServers: daemonMcp,
        approvalTimeoutMs: boot.approval_timeout_ms,
        daemonAuthSecret: boot.daemon_auth,
        daemonHost: boot.daemon_host,
        hookPort: boot.hook_port,
        transcripts: new ClaudeTranscripts(boot.claude_projects_root),
      });
    }
    if (id === 'codex') {
      return new CodexRuntime({ ...gated, bin: this.bin('codex', resolveCodexBin, codexVersion), transcripts: transcripts('codex') });
    }
    if (id === 'cursor') {
      const bin = this.bin('cursor', resolveCursorBin, cursorVersion);
      return new CursorRuntime({ ...gated, bin, runtimeDir: this.runtimeDir, transcripts: transcripts('cursor') });
    }
    const agentId = id.slice('acp:'.length);
    if (acpAgent?.id !== agentId) throw new Error(`spawn for ${id} carries no matching acp_agent`);
    return new AcpRuntime({
      agent: acpAgent,
      bin: findOnPath(acpAgent.command),
      host: this.host,
      mcpServers,
      transcripts: transcripts(`acp-${agentId}`),
      nativeIds: NO_NATIVE_IDS,
      actionBody: NO_ACTION_BODY,
    });
  }

  private bin(id: string, resolve: () => string | null, version: (bin: string) => string | null): string | null {
    if (!this.bins.has(id)) {
      const bin = resolve();
      this.bins.set(id, bin && version(bin) ? bin : null);
    }
    return this.bins.get(id)!;
  }
}
