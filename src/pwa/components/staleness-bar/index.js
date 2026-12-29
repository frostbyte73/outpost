import { conn } from '../../state/conn.js';
import { activeBackend, workspace } from '../../state/workspace.js';
import { backends } from '../../state/backends.js';
import { stalenessLabel } from '../../vm/workspaces.js';

// The active workspace's "Build box offline · last seen 4m ago" strip. Mounted once above both layouts.

const TICK_MS = 10_000;

export function mountStalenessBar(el) {
  if (!el) return () => {};
  el.setAttribute('role', 'status');
  let timer = 0;
  const paint = () => {
    const label = stalenessLabel(conn.get(), activeBackend()?.name ?? 'This backend', Date.now());
    el.hidden = !label;
    if (label && el.textContent !== label) el.textContent = label;
    if (label && !timer) timer = setInterval(paint, TICK_MS);
    if (!label && timer) { clearInterval(timer); timer = 0; }
  };
  const unsubs = [conn.subscribe(paint), workspace.subscribe(paint), backends.subscribe(paint)];
  paint();
  return () => { for (const u of unsubs) u(); clearInterval(timer); };
}
