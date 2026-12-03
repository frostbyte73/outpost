import { test, expect } from './harness/browser.js';

// The sidebar's collapse button is the visible twin of ⌘B: it must work both ways, and the
// collapsed rail must keep the usage bars rather than hiding usage altogether.
test('sidebar collapse button toggles the rail and keeps usage visible', async ({ outpostPage }) => {
  const page = outpostPage;
  await page.setViewportSize({ width: 1440, height: 900 });
  const sidebar = page.locator('.o-sidebar');
  const toggle = page.locator('#sb-collapse');
  const usage = page.locator('#sb-usage');

  await expect(toggle).toBeVisible();
  await expect(sidebar).not.toHaveClass(/is-collapsed/);
  await expect(toggle).toHaveAttribute('aria-label', 'Collapse sidebar');
  await expect(toggle).toHaveAttribute('title', /Collapse sidebar \(.+\)/);

  await toggle.click();
  await expect(sidebar).toHaveClass(/is-collapsed/);
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-label', 'Expand sidebar');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(usage).toBeVisible();
  await expect(page.locator('#sb-usage-5h-pct')).toBeHidden();
  await expect(usage).toHaveAttribute('title', /^5h .+ · 7d .+$/);

  // The collapsed state persists across a reload, and the button is still the way back.
  await page.reload();
  await expect(sidebar).toHaveClass(/is-collapsed/);
  await page.locator('#sb-collapse').click();
  await expect(sidebar).not.toHaveClass(/is-collapsed/);
  await expect(page.locator('#sb-usage-5h-pct')).toBeVisible();
});
