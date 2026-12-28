import { describe, it, expect, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSessionFile } from '../../src/files/read.js';
import { FileError, sessionRoots, type RootsDeps } from '../../src/files/roots.js';
import { TranscriptItemParser } from '../../src/runtime/claude/transcript-parse.js';
import type { SessionLocation } from '../../src/runtime/types.js';

let worktree: string;
let sibling: string;
let ownCwd: string;
let secret: string;
let scratch: string;
// The same file under tmpdir()'s own spelling, which on macOS runs through the root-owned /var link
let rawScratch: string;
let records: unknown[];
let seq = 0;

// Items come from the real Claude parser, so the test sees the statuses a session's transcript produces
const deps: RootsDeps = {
  sessionStore: {
    // The transcript dir's representative cwd is a sibling's, not the session's own
    findSession: () => ({ cwd: sibling } as SessionLocation),
    sessionCwd: () => ownCwd,
    readItems: (_id, _before, forHandoff) => {
      const parser = new TranscriptItemParser([], forHandoff);
      for (const r of records) parser.push(r);
      return parser.items;
    },
  },
  worktreeRecordFor: () => undefined,
  runtimeDir: join(tmpdir(), 'no-outpost-runtime'),
};

// `result` omitted: the call never got a result (still awaiting approval)
function claudeCall(name: string, file_path: string, result?: { is_error?: boolean; rejected?: boolean }): unknown[] {
  const id = `toolu_${seq++}`;
  const use = { type: 'assistant', message: { id: `m${id}`, content: [{ type: 'tool_use', id, name, input: { file_path } }] } };
  if (!result) return [use];
  const content = [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(result.is_error ? { is_error: true } : {}) }];
  return [use, { type: 'user', message: { content }, ...(result.rejected ? { toolUseResult: 'User rejected tool use' } : {}) }];
}

async function statusOf(path: string): Promise<number> {
  try {
    await readSessionFile(sessionRoots(deps, 's1')!, path, { offset: 0, length: 0, tailLines: 0 });
    return 200;
  } catch (e) {
    if (e instanceof FileError) return e.status;
    throw e;
  }
}

beforeEach(() => {
  const rawBase = mkdtempSync(join(tmpdir(), 'file-roots-'));
  rawScratch = join(rawBase, 'scratch', 'report.md');
  const base = realpathSync(rawBase);
  worktree = join(base, 'wt');
  sibling = join(base, 'wt_sibling');
  secret = join(base, 'home', '.ssh', 'config');
  scratch = join(base, 'scratch', 'report.md');
  for (const f of [join(worktree, 'a.md'), join(sibling, 'b.md'), secret, scratch]) {
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, `# ${f}\n`);
  }
  ownCwd = worktree;
  symlinkSync(secret, join(worktree, 'ssh-link'));
  records = [];
});

describe('session file roots', () => {
  it('refuses a worktree symlink out of the roots, even one the session read', async () => {
    records = claudeCall('Read', join(worktree, 'ssh-link'), {});
    expect(await statusOf('ssh-link')).toBe(403);
  });

  it('refuses a path the session never touched, including in a sibling sharing its transcript dir', async () => {
    expect(await statusOf(secret)).toBe(403);
    expect(await statusOf(join(sibling, 'b.md'))).toBe(403);
    expect(await statusOf('a.md')).toBe(200);
  });

  it('serves a file outside the roots that a completed write touched', async () => {
    records = claudeCall('Write', rawScratch, {});
    const read = await readSessionFile(sessionRoots(deps, 's1')!, scratch, { offset: 0, length: 0, tailLines: 0 });
    expect(read.bytes.toString()).toBe(`# ${scratch}\n`);
    expect(read.mediaType).toBe('text/markdown');
  });

  it('grants nothing for a write that errored, was rejected, or never got a result', async () => {
    records = [
      ...claudeCall('Write', scratch, { is_error: true }),
      ...claudeCall('Write', scratch, { rejected: true }),
      ...claudeCall('Write', scratch),
    ];
    expect(await statusOf(scratch)).toBe(403);
  });

  it('grants nothing for a completed relative path, even with no real cwd to resolve it', async () => {
    const env = join(scratch, '..', '.env');
    writeFileSync(env, 'SECRET=1\n');
    records = [...claudeCall('Write', '.env', {}), ...claudeCall('Read', '../scratch/.env', {})];
    expect(sessionRoots(deps, 's1')!.files.size).toBe(0);
    expect(await statusOf(env)).toBe(403);

    ownCwd = join(worktree, 'gone');
    expect(sessionRoots(deps, 's1')!.files.size).toBe(0);
    expect(await statusOf('.env')).toBe(404);
    expect(await statusOf(env)).toBe(403);
  });
});
