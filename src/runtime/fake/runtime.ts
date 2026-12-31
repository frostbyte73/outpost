import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CAPABILITIES } from '../claude/runtime.js';
import { canonicalToolName } from '../tools.js';
import type {
  AgentRuntime, RuntimeHost, RuntimeSession, StartCallbacks, StartOpts, ToolCallItem, TranscriptReader,
} from '../types.js';

export interface FakeRuntimeOpts {
  host: () => RuntimeHost;
  mcpUrl: string;
  // Holds `marker` (the journal lesson to submit), `mcp.go` (the test's trigger) and `log.ndjson` (what happened)
  dir: string;
}

interface McpReply { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { message?: string } }

const NO_TRANSCRIPTS: TranscriptReader = {
  scanProjectDirs: () => [],
  projectDirFor: (cwd) => cwd,
  readItems: () => [],
  readSubagents: () => [],
  deleteTranscript: () => false,
};

// A scripted stand-in for Claude in the session host (OUTPOST_HOST_FAKE_RUNTIME): one gated Bash call, one outpost MCP call
export class FakeRuntime implements AgentRuntime {
  readonly id = 'claude';
  readonly capabilities = CAPABILITIES;
  readonly available = true;
  readonly transcripts = NO_TRANSCRIPTS;

  constructor(private readonly o: FakeRuntimeOpts) {}

  deliverActions(): void {}

  contextWindowHint(): number | null {
    return null;
  }

  start(opts: StartOpts, cb: StartCallbacks): RuntimeSession {
    let started = false;
    let exited = false;
    return {
      sendTurn: (turn) => {
        this.log({ k: 'turn', text: turn.text });
        if (started) return;
        started = true;
        this.script(opts, cb).catch((e: Error) => this.log({ k: 'script_failed', error: e.message }));
      },
      interrupt: () => {},
      kill: async () => {
        if (exited) return;
        exited = true;
        cb.onExit(0);
      },
    };
  }

  private async script(opts: StartOpts, cb: StartCallbacks): Promise<void> {
    const host = this.o.host();
    cb.onEvent({ type: 'session.started', sessionId: opts.sessionId, mcpServers: [] });
    cb.onEvent({ type: 'turn.started' });

    const bash: ToolCallItem = {
      type: 'tool_call', id: 'toolu_fake_gate', kind: 'command_execution', tool: canonicalToolName('Bash'), rawName: 'Bash',
      input: { command: 'touch sigkill-gate' }, status: 'inProgress',
    };
    cb.onEvent({ type: 'item.started', item: bash });
    const gate = host.gateToolCall({ sessionId: opts.sessionId, toolUseId: bash.id, tool: bash.tool, rawName: bash.rawName, input: bash.input });
    this.log({ k: 'gate_opened' });

    while (!existsSync(join(this.o.dir, 'mcp.go'))) await sleep(25);
    const args = { action: 'test.sigkill', jobId: 'sigkill', outcome: 'ok', lesson: readFileSync(join(this.o.dir, 'marker'), 'utf8').trim() };
    const rawName = 'mcp__outpost__submit_journal';
    const mcp: ToolCallItem = {
      type: 'tool_call', id: 'toolu_fake_mcp', kind: 'mcp_tool_call', tool: canonicalToolName(rawName), rawName, input: args, status: 'inProgress',
    };
    cb.onEvent({ type: 'item.started', item: mcp });
    this.log({ k: 'mcp_sent' });
    const call = fetch(this.o.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-outpost-launch': opts.launchCredential ?? '' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'submit_journal', arguments: args } }),
    }).then((r) => r.json() as Promise<McpReply>).catch((e: Error): McpReply => ({ error: { message: e.message } }));

    const d = await gate;
    this.log({ k: 'gate_decided', allow: d.allow, ...(d.allow ? {} : { reason: d.reason }) });
    cb.onEvent({ type: 'item.completed', item: { ...bash, status: d.allow ? 'completed' : 'declined', resultText: 'fake: not executed' } });

    const r = await call;
    const ok = !r.error && !r.result?.isError;
    const text = r.error?.message ?? r.result?.content?.[0]?.text ?? '';
    this.log({ k: 'mcp_result', ok, text });
    cb.onEvent({ type: 'item.completed', item: { ...mcp, status: ok ? 'completed' : 'failed', resultText: text } });

    cb.onEvent({ type: 'turn.completed', state: 'completed' });
    host.onTurnEnded(opts.sessionId);
  }

  private log(entry: Record<string, unknown>): void {
    appendFileSync(join(this.o.dir, 'log.ndjson'), `${JSON.stringify(entry)}\n`);
  }
}
