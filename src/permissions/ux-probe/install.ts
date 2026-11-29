import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { sq, writeAtomic } from '../screenshot/install.js';

// Always overwritten: a stale or tampered copy must not survive a restart.
export function installUxProbeTool(runtimeDir: string, repoDir: string): void {
  const bin = join(runtimeDir, 'bin');
  const lockdown = join(bin, 'outpost-screenshot.mjs');
  if (!existsSync(lockdown)) throw new Error('outpost-screenshot is not installed; the probe needs its request lockdown');
  const req = createRequire(join(repoDir, 'package.json'));
  const script = join(bin, 'outpost-ux-probe.mjs');
  writeAtomic(script, readFileSync(join(repoDir, 'src/permissions/ux-probe/probe.mjs'), 'utf8'), 0o644);
  writeAtomic(join(bin, 'outpost-ux-probe'), [
    '#!/bin/sh',
    `OUTPOST_UX_PROBE_PLAYWRIGHT=${sq(req.resolve('@playwright/test'))} OUTPOST_UX_PROBE_AXE=${sq(req.resolve('axe-core/axe.min.js'))} OUTPOST_UX_PROBE_LOCKDOWN=${sq(lockdown)} exec ${sq(process.execPath)} ${sq(script)} "$@"`,
    '',
  ].join('\n'), 0o755);
}
