import { describe, it, expect } from 'vitest';
import { validateWhat } from '../../src/routes/schedules.js';

describe('validateWhat native', () => {
  it('accepts a native what with a handler', () => {
    expect(validateWhat({ kind: 'native', handler: 'pr-watcher' })).toBeNull();
  });
  it('rejects a native what without a handler', () => {
    expect(validateWhat({ kind: 'native' } as any)).toMatch(/handler/);
  });
});

describe('validateWhat script timeoutSec', () => {
  const script = { kind: 'script' as const, script: 'true', cwd: '/tmp' };
  it('accepts a script without a timeout, or with a whole number of seconds', () => {
    expect(validateWhat(script)).toBeNull();
    expect(validateWhat({ ...script, timeoutSec: 900 })).toBeNull();
  });
  it('rejects a timeout that is not a whole number of seconds in range', () => {
    for (const timeoutSec of [0, -5, 1.5, 86_401, '900' as unknown as number]) {
      expect(validateWhat({ ...script, timeoutSec })).toMatch(/timeoutSec/);
    }
  });
});
