import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const renderHtml = vi.fn(async ({ out }: { out: string }) => out);
vi.mock('../../src/permissions/screenshot/capture.mjs', async (orig) => ({
  ...(await orig<typeof import('../../src/permissions/screenshot/capture.mjs')>()),
  renderHtml,
}));

const { renderTile, renderMockupCell } = await import('../../src/permissions/screenshot/render-tile.js');

describe('renderTile', () => {
  it('settles, and leaves the render queue free for the next call', async () => {
    const deps = { screenshotsDir: join(mkdtempSync(join(tmpdir(), 'rt-')), 'shots'), repoDir: process.cwd() };
    const tile = await renderTile({ html: '<p>ping</p>', width: 400, height: 300 }, deps);
    expect(tile.light).toMatch(/^\/api\/screenshots\//);
    expect(tile.dark).toMatch(/^\/api\/screenshots\//);
    await renderTile({ html: '<p>again</p>', width: 400, height: 300 }, deps);
    await renderMockupCell('<p>cell</p>', 400, 300, 'light', deps);
    expect(renderHtml).toHaveBeenCalledTimes(5);
  }, 5000);
});
