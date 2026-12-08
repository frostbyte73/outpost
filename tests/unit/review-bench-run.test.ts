import { describe, expect, it } from 'vitest';
import { parseReviewOutput } from '../../src/eval/review-bench/review-run.js';

describe('parseReviewOutput', () => {
  it('accepts the review-diff output shape', () => {
    const raw = JSON.stringify({
      summary: 'Five files changed; one off-by-one in pagination, two stale comments to delete.',
      issues: [
        { severity: 'error', file: 'src/page.ts', line: 47, comment: 'loop ends at length-1, drops the last row.' },
        { severity: 'info', file: 'src/page.ts', line: 12, comment: 'Comment restates the function name.' },
      ],
    });
    const out = parseReviewOutput(raw);
    expect(out.issues).toHaveLength(2);
    expect(out.issues[0]).toEqual({ severity: 'error', file: 'src/page.ts', line: 47, comment: 'loop ends at length-1, drops the last row.' });
  });

  it('rejects anything that is not the review JSON', () => {
    expect(() => parseReviewOutput('not json')).toThrow('review output is not the review JSON');
    expect(() => parseReviewOutput('{"summary":"x"}')).toThrow('review output is not the review JSON');
    expect(() => parseReviewOutput('{"summary":"x","issues":[{"severity":"critical","comment":"y"}]}')).toThrow('review output is not the review JSON');
  });
});
