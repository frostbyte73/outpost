import { expect, it } from 'vitest';
import { MAX_CALL, tailStart } from '../../src/files/read.js';

it('starts a tail cut at the 10 MB floor on a whole line', async () => {
  const floor = 100;
  const start = (newlines: number[]) => {
    const buf = Buffer.alloc(MAX_CALL + floor, 'a');
    for (const i of newlines) buf[i] = 0x0a;
    return tailStart(async (pos, len) => buf.subarray(pos, pos + len), buf.length, 2000);
  };
  expect(await start([floor + 5])).toBe(floor + 6);
  expect(await start([floor - 1, floor + 5])).toBe(floor);
  // A last line longer than the window can only be shown cut
  expect(await start([])).toBe(floor);
});
