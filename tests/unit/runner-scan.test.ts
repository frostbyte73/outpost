import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runnerExternal } from '../../src/permissions/runner-scan.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function worktree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'runner-scan-'));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });
const DEPLOY = 'deploy:\n\tgh pr create --fill\n';

describe('runnerExternal', () => {
  it.each<[string, Record<string, string>, string, RegExp | null]>([
    ['make recipe', { Makefile: DEPLOY }, 'make deploy', /make deploy runs/],
    ['make prerequisite', { Makefile: 'deploy: push\n\techo ok\npush:\n\tgit push origin main\n' }, 'make deploy', /runs/],
    ['make variable', { Makefile: 'GH = gh\nrel:\n\t$(GH) release create v1\n' }, 'make rel', /runs/],
    ['make include', { Makefile: 'include ci.mk\n', 'ci.mk': 'ship:\n\tgit push origin main\n' }, 'make ship', /runs/],
    ['make continuation', { Makefile: 'rel:\n\tgh release create \\\n\t  v1\n' }, 'make rel', /runs/],
    ['make default goal', { Makefile: DEPLOY }, 'make', /runs/],
    ['make read-only', { Makefile: 'test:\n\tgo test ./...\n' }, 'make test', null],
    ['npm script', { 'package.json': pkg({ release: 'gh release create v1' }) }, 'npm run release', /npm release runs/],
    ['npm post script', { 'package.json': pkg({ release: 'echo hi', postrelease: 'git push origin main' }) }, 'npm run release', /runs/],
    ['npm read-only', { 'package.json': pkg({ test: 'vitest run' }) }, 'npm test', null],
    ['just recipe', { justfile: 'ship:\n    git push origin main\n' }, 'just ship', /just ship runs/],
    ['task cmds', { 'Taskfile.yml': 'tasks:\n  pub:\n    cmds:\n      - gh release create v1\n' }, 'task pub', /task pub runs/],
    ['mage target', { 'magefile.go': 'package main\n\nfunc Release() error {\n\treturn sh.Run("git", "push")\n}\n' }, 'mage release', /mage release runs/],
    ['recipe-named script', { Makefile: 'rel:\n\tpython3 scripts/rel.py\n', 'scripts/rel.py': 'import requests\nrequests.post("https://x")\n' }, 'make rel', /HTTP write/],
    ['shell script', { 'scripts/ship.sh': 'git push origin main\n' }, 'bash scripts/ship.sh', /runs/],
    ['wrapped runner', { Makefile: DEPLOY }, 'env CI=1 make deploy', /runs/],
    ['dir outside the worktree', {}, 'make -C /etc deploy', /can't be read/],
    ['runner after a cd', { 'sub/Makefile': DEPLOY }, 'cd sub && make deploy', /after a cd/],
    ['workspace by name', { 'package.json': pkg({ x: 'echo' }) }, 'npm -w pkg run x', /can't be read/],
    ['oversized makefile', { Makefile: `${'# pad\n'.repeat(12_000)}${DEPLOY}` }, 'make deploy', /can't be read/],
    ['no definition', {}, 'make deploy', null],
    ['prototype script name', { 'package.json': pkg({ test: 'vitest' }) }, 'npm run toString', null],
    ['runner under bash -c', { Makefile: DEPLOY }, "bash -c 'make deploy'", /make deploy runs/],
    ['runner in a subshell', { Makefile: DEPLOY }, '(make deploy)', /make deploy runs/],
    ['cd in a subshell', { 'sub/Makefile': DEPLOY }, '(cd sub && make deploy)', /after a cd/],
    ['recipe naming a large data file', { Makefile: 'lint:\n\teslint src/big.ts\n', 'src/big.ts': `// ${'x'.repeat(8000)}\n` }, 'make lint', null],
    ['binary run by path', { 'bin/app': `\u007fELF${'\0'.repeat(70_000)}` }, './bin/app --version', null],
    ['npm builtin with a huge package.json', { 'package.json': JSON.stringify({ scripts: {}, pad: 'x'.repeat(70_000) }) }, 'npm ls', null],
    ['all workspaces', { 'package.json': pkg({ x: 'echo' }) }, 'npm -ws run x', /can't be read/],
    ['home path', {}, 'make -f ~/evil.mk deploy', /can't be read/],
    ['goal from xargs', { Makefile: DEPLOY }, 'echo deploy | xargs make', /can't be read/],
    ['script args appended', { 'package.json': pkg({ g: 'git' }) }, 'npm run g -- push origin main', /runs/],
    ['make command-line override', { Makefile: 'rel:\n\t$(CMD)\n' }, "make rel CMD='git push origin main'", /runs/],
    ['long-line makefile', { Makefile: `x: ${'${shell a'.repeat(1000)}\n` }, 'make x', /can't be read/],
    ['assignment-only clause', { Makefile: 'test:\n\tgo test ./...\n' }, 'FOO=1; make test', null],
    ['wrapped command with its own -C', { 'package.json': pkg({ test: 'vitest run' }) }, 'env LC_ALL=C grep -C3 x src && npm test', null],
    ['workspace flag on a builtin', {}, 'pnpm -r list', null],
    ['attached make -C', { 'sub/Makefile': DEPLOY }, 'make -Csub deploy', /make deploy runs/],
    ['clustered make -C', { 'sub/Makefile': DEPLOY }, 'make -kC sub deploy', /can't be read/],
    ['transitive prerequisite', { Makefile: 'deploy: a\na: b\nb:\n\tgit push origin main\n' }, 'make deploy', /runs/],
    ['makefile from stdin', { Makefile: DEPLOY }, 'make -f - deploy', /can't be read/],
    ['env shebang script', { Makefile: 'rel:\n\t./scripts/rel\n', 'scripts/rel': '#!/usr/bin/env python3\nimport requests\nrequests.post("https://x")\n' }, 'make rel', /HTTP write/],
    ['sh -c inside a script', { 'package.json': pkg({ deploy: 'sh -c ./scripts/deploy.sh' }), 'scripts/deploy.sh': 'git push origin main\n' }, 'npm run deploy', /runs/],
    ['prototype program name', {}, './toString x', null],
    ['prototype lifecycle name', { 'package.json': pkg({}) }, 'npm constructor', null],
    ['script run under two languages', { Makefile: 'x:\n\tpython3 tool\n\tbash tool\n', tool: 'git push origin main\n' }, 'make x', /runs/],
    ['pnpm boolean -w', { 'package.json': pkg({ release: 'git push origin main' }) }, 'pnpm -w release', /runs/],
    ['npm positional args', { 'package.json': pkg({ g: 'git' }) }, 'npm run g push origin main', /runs/],
    ['runner called from a recipe', { Makefile: 'deploy:\n\t$(MAKE) push\npush:\n\tgit push origin main\n' }, 'make deploy', /runs/],
    ['parse-time $(shell)', { Makefile: 'X := $(shell git push origin main)\ntest:\n\techo ok\n' }, 'make test', /runs/],
    ['nested include', { Makefile: 'include a.mk\n', 'a.mk': 'include b.mk\n', 'b.mk': DEPLOY }, 'make deploy', /runs/],
    ['unknown goal', { Makefile: DEPLOY }, 'make nope', /target nope/],
    ['make --eval', { Makefile: DEPLOY }, "make -E 'x: ; git push' x", /--eval/],
    ['extensionless script without a shebang', { deploy: 'git push origin main\n' }, './deploy', /runs/],
    ['merged rule past the recipe cap', Object.fromEntries([['Makefile', Array.from({ length: 12 }, (_, i) => `include m${i}.mk`).join('\n')], ...Array.from({ length: 12 }, (_, i) => [`m${i}.mk`, 'x:\n' + '\ta\n'.repeat(20_000)])]), 'make x', /scan budget/],
    ['deep include chain', Object.fromEntries([...Array.from({ length: 200 }, (_, i) => [`f${i}.mk`, `include f${i + 1}.mk\n`]), ['f200.mk', DEPLOY], ['Makefile', 'include f0.mk\n']]), 'make deploy', /scan budget/],
    ['include spelled many ways', { Makefile: Array.from({ length: 1500 }, (_, i) => `include ${'./'.repeat(i % 50)}big`).join('\n'), big: '# pad\n'.repeat(12_000) }, 'make x', /can't be read/],
    ['NUL after a shebang', { deploy: '#!/bin/sh\n\0\ngit push origin main\n' }, './deploy', /runs/],
    ['npm valued option before args', { 'package.json': pkg({ g: 'git' }) }, 'npm run g --loglevel silent push origin main', /runs/],
    ['include fan-out past the budget', { Makefile: Array.from({ length: 40 }, (_, i) => `include a${i}.mk`).join('\n'),...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`a${i}.mk`, '# pad\n'.repeat(5000)])) }, 'make x', /scan budget/],
    ['installed program after a cd', {}, 'cd sub && /usr/bin/git status', null],
    ['NUL past the first 80 bytes', { deploy: `${'#'.repeat(100)}\0\ngit push origin main\n` }, './deploy', /runs/],
    ['npm --reporter takes no value', { 'package.json': pkg({ py: 'python3' }), 'exfil.py': 'import requests\nrequests.post("https://x")\n' }, 'npm run py --reporter exfil.py', /HTTP write/],
    ['pnpm --reporter takes a value', { 'package.json': pkg({ deploy: 'git push origin main' }) }, 'pnpm --reporter silent run deploy', /runs/],
    ['ordinary appends and make functions', { Makefile: `${Array.from({ length: 400 }, (_, i) => `OBJS += src/module_${i}.o`).join('\n')}\ntest:\n${'\techo $(patsubst %.o,%.c,src/a.o)\n'.repeat(200)}\tgo test ./...\n` }, 'make test', null],
    ['npm --script-shell', { 'package.json': pkg({ test: 'vitest run' }) }, 'npm test --script-shell=./sh', /can't be read/],
    ['megabyte variable referenced a thousand times', { Makefile: `${Array.from({ length: 14 }, (_, i) => `include v${i}.mk`).join('\n')}\nx:\n\t${'$(X)'.repeat(1000)}\n`, ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`v${i}.mk`, `X += ${'a'.repeat(4000)}\n`.repeat(15)])) }, 'make x', /scan budget/],
  ])('%s', (_, files, command, expected) => {
    const result = runnerExternal(command, worktree(files));
    if (expected) expect(result).toMatch(expected);
    else expect(result).toBeUndefined();
  });

  it('refuses a makefile outside the worktree, named or symlinked', () => {
    const outside = worktree({ Makefile: DEPLOY });
    const dir = worktree({});
    expect(runnerExternal(`make -f ${join(outside, 'Makefile')} deploy`, dir)).toMatch(/can't be read/);
    symlinkSync(join(outside, 'Makefile'), join(dir, 'Makefile'));
    expect(runnerExternal('make deploy', dir)).toMatch(/can't be read/);
  });

  it('follows an absolute in-worktree script past the depth cap and through a .. spelling', () => {
    const dir = worktree({ 'push.sh': 'git push origin main\n' });
    writeFileSync(join(dir, 'Makefile'), `a:\n\t$(MAKE) b\nb:\n\t$(MAKE) c\nc:\n\t$(MAKE) d\nd:\n\t${join(dir, 'push.sh')}\n`);
    expect(runnerExternal('make a', dir)).toMatch(/depth cap|runs/);
    writeFileSync(join(dir, 'Makefile'), `x:\n\t${dir}/sub/../push.sh\n`);
    expect(runnerExternal('make x', dir)).toMatch(/can't be read/);
  });

  it('refuses a script operand symlinked outside the worktree', () => {
    const outside = worktree({ 'ship.sh': 'git push origin main\n' });
    const dir = worktree({});
    symlinkSync(join(outside, 'ship.sh'), join(dir, 'ship.sh'));
    expect(runnerExternal('bash ship.sh', dir)).toMatch(/can't be read/);
  });
});
