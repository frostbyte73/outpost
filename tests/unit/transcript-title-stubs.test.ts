import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeTranscripts } from '../../src/runtime/claude/transcripts.js';

function projectWith(files: Record<string, object[]>) {
  const root = mkdtempSync(join(tmpdir(), 'tstub-'));
  const proj = join(root, '-p');
  mkdirSync(proj);
  for (const [id, lines] of Object.entries(files)) {
    writeFileSync(join(proj, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  return new ClaudeTranscripts(root).scanProjectDirs(new Set())[0]!;
}

describe('ai-title-only transcripts', () => {
  it('are not listed as sessions', () => {
    const p = projectWith({
      real: [{ type: 'user', cwd: tmpdir(), timestamp: new Date().toISOString(), message: { content: 'fix the bug' } }],
      stub: [{ type: 'ai-title', aiTitle: 'Review security vulnerabilities', sessionId: 'stub' }],
    });
    expect(p.sessions.map((s) => s.id)).toEqual(['real']);
  });

  it('lend their ai-title to a session with no usable first prompt', () => {
    const p = projectWith({
      s: [
        { type: 'user', cwd: tmpdir(), timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } },
        { type: 'ai-title', aiTitle: 'Debug the flaky test', sessionId: 's' },
      ],
    });
    expect(p.sessions[0]!.title).toBe('Debug the flaky test');
  });
});
