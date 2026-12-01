import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GENERIC_AI_RULES, OFF_TOKEN_RULES } from '../ui-check/static.js';

describe('src/pwa/DESIGN.md banned defaults', () => {
  it('lists exactly the rules ui:check enforces', () => {
    const md = readFileSync(new URL('../../src/pwa/DESIGN.md', import.meta.url), 'utf8');
    const listed = new Set([...md.matchAll(/`ui:check ([a-z-]+)`/g)].map((m) => m[1]));
    expect(listed).toEqual(new Set([...GENERIC_AI_RULES, ...OFF_TOKEN_RULES]));
  });
});
