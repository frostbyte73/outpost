import { describe, it, expect } from 'vitest';
import { Allowlist, type AllowlistConfig } from '../../src/permissions/allowlist.js';
import { lintPermissionRule } from '../../src/permissions/write-shape.js';
import groups from '../../config/permission-groups.default.json' with { type: 'json' };

const g = groups.read as AllowlistConfig;
const core = groups.core as AllowlistConfig;
const read = new Allowlist({
  alwaysAllow: [...core.alwaysAllow, ...g.alwaysAllow],
  alwaysAllowBashPatterns: [...core.alwaysAllowBashPatterns, ...g.alwaysAllowBashPatterns],
  alwaysAllowMcpPatterns: [...core.alwaysAllowMcpPatterns, ...g.alwaysAllowMcpPatterns],
  alwaysAllowPathPatterns: [...(core.alwaysAllowPathPatterns ?? []), ...(g.alwaysAllowPathPatterns ?? [])],
});
const allows = (command: string) => read.allows('Bash', { command });

describe('the read group and outpost-ux-probe', () => {
  it('allows a local URL in each spelling, with the closed flag set', () => {
    for (const c of [
      'outpost-ux-probe http://localhost:5173/',
      "outpost-ux-probe 'http://127.0.0.1:8080/x?y=1&z=2'",
      'outpost-ux-probe "http://[::1]:3000/"',
      'outpost-ux-probe --width 390 --height 844 --color-scheme dark https://localhost/',
    ]) expect(allows(c), c).toBe(true);
  });

  it('denies an output operand, a second URL and the flags the screenshot rule has but this one does not', () => {
    for (const c of [
      'outpost-ux-probe http://localhost/ /tmp/x.png',
      'outpost-ux-probe http://localhost/ http://localhost:1/',
      'outpost-ux-probe --full-page http://localhost/',
      'outpost-ux-probe --eval x http://localhost/',
    ]) expect(allows(c), c).toBe(false);
  });

  it('passes the write-shape lint', () => {
    const rule = groups.read.alwaysAllowBashPatterns.find((r) => r.startsWith('^outpost-ux-probe'))!;
    expect(lintPermissionRule('bash', rule, false).ok).toBe(true);
  });
});
