import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gitUncommittedAdditions } from '../../src/git/git-ops.js';
import { estimateMiss, handWrittenSize, isHandWritten } from '../../src/steps/plan-size.js';

describe('isHandWritten', () => {
  it('leaves out tests, fixtures, generated code and lockfiles', () => {
    for (const p of [
      'MajulaKit/Tests/MajulaKitTests/DiffCommentsTests.swift', 'tests/unit/a.test.ts', 'src/a.spec.ts',
      'Majula/Cockpit/Fixtures.swift', 'MajulaKit/Sources/MajulaKit/Generated/majula/v1/majula.pb.swift',
      'package-lock.json', 'gen/api_pb.ts',
    ]) expect(isHandWritten(p), p).toBe(false);
    for (const p of ['Majula/DiffReview/DiffCommentsModel.swift', 'src/work/engine.ts', 'README.md']) {
      expect(isHandWritten(p), p).toBe(true);
    }
  });
});

describe('estimateMiss', () => {
  it('flags a diff well past the estimate, and not one within the slack or the noise floor', () => {
    expect(estimateMiss({ files: 12, lines: 960 }, { files: 15, lines: 1250 })).toMatch(/960/);
    expect(estimateMiss({ files: 8, lines: 500 }, { files: 9, lines: 600 })).toBeUndefined();
    expect(estimateMiss({ files: 2, lines: 40 }, { files: 2, lines: 120 })).toBeUndefined();
  });
});

describe('gitUncommittedAdditions', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('counts tracked edits, renames and untracked files, and zeroes binaries', async () => {
    dir = mkdtempSync(join(tmpdir(), 'plan-size-'));
    const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    writeFileSync(join(dir, 'a.ts'), 'one\n');
    writeFileSync(join(dir, 'old name.ts'), 'x\ny\nz\n');
    git('add', '-A'); git('commit', '-qm', 'base');

    writeFileSync(join(dir, 'a.ts'), 'one\ntwo\nthree\n');
    git('mv', 'old name.ts', 'new name.ts');
    writeFileSync(join(dir, 'new name.ts'), 'x\ny\nz\nw\n');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b.ts'), 'b1\nb2\nb3\nb4\nb5');
    writeFileSync(join(dir, 'img.bin'), Buffer.from([0, 1, 2, 0]));

    const got = await gitUncommittedAdditions(dir);
    expect(new Map(got!.map((c) => [c.path, c.added]))).toEqual(new Map([
      ['a.ts', 2], ['new name.ts', 1], ['sub/b.ts', 5], ['img.bin', 0],
    ]));
    expect(handWrittenSize(got!)).toEqual({ files: 4, lines: 8 });
  });
});
