// Plain ESM: the daemon installs this file verbatim and runs it with node, not tsx.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const USAGE = 'usage: outpost-ux-probe [--width N] [--height N] [--color-scheme light|dark] <http://localhost…>';

/** Loads a local URL under outpost-screenshot's request lockdown and returns its WCAG 2.2 AA and keyboard findings. */
export async function probe({ url, chromium, openLocalPage, isSameOrigin, RefusedError, axeSource, width, height, colorScheme, timeoutMs = 30_000, maxTabs = 200 }) {
  const { page, origin, throwIfBlocked, close } = await openLocalPage({ url, chromium, width, height, colorScheme, timeoutMs });
  try {
    const { violations, tabOrder } = await probePage(page, { axeSource, maxTabs });
    throwIfBlocked();
    if (!isSameOrigin(page.url(), origin)) throw new RefusedError(`refused: page ended at ${page.url()}`);
    return { url, violations, tabOrder };
  } finally {
    await close();
  }
}

/** Runs the WCAG 2.2 AA and keyboard checks on an already-loaded page; the caller owns its lockdown. */
export async function probePage(page, { axeSource, maxTabs = 200 }) {
  const violations = await axeViolations(page, axeSource);
  const walk = await keyboardWalk(page, maxTabs);
  violations.push(...walk.violations);
  return { violations, tabOrder: walk.tabOrder };
}

async function axeViolations(page, axeSource) {
  // Evaluated over CDP, so a page CSP can't block it and no request leaves the page.
  await page.evaluate(axeSource);
  const found = await page.evaluate(async (tags) => {
    const res = await window.axe.run(document, { runOnly: { type: 'tag', values: tags } });
    return res.violations.map((v) => ({
      id: v.id, help: v.help, tags: v.tags,
      nodes: v.nodes.map((n) => ({ target: n.target.flat().join(' '), failureSummary: n.failureSummary ?? '', html: n.html })),
    }));
  }, AXE_TAGS);
  return found.flatMap((v) => v.nodes.map((n) => ({
    criterion: criterionOf(v.tags),
    id: v.id,
    selector: n.target,
    summary: v.help,
    evidence: clip(`${n.failureSummary} · ${n.html}`, 300),
  })));
}

function criterionOf(tags) {
  for (const t of tags) {
    const m = /^wcag(\d)(\d)(\d+)$/.exec(t);
    if (m) return `${m[1]}.${m[2]}.${m[3]}`;
  }
  return null;
}

function clip(s, n) {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// A Tab cycle that skips body and some tabbable element is a trap (2.1.2) only if Shift+Tab and Escape can't leave it either.
async function keyboardWalk(page, maxTabs) {
  await page.evaluate(installPageHelpers);
  const { total, before } = await page.evaluate(() => {
    document.activeElement?.blur();
    const els = window.__uxp.tabbable();
    return { total: els.length, before: els.map((el) => [window.__uxp.sel(el), window.__uxp.style(el)]) };
  });
  const unfocused = new Map(before);
  const current = () => page.evaluate(() => window.__uxp.current());
  const violations = [];
  const tabOrder = [];
  const seq = [];
  let cycle = null;
  let limit = Math.min(maxTabs, 2 * total + 2);
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press('Tab');
    const { sel, style, opaque } = await current();
    // Focus moving inside a closed shadow root or cross-origin frame reads as the same host each Tab; not a revisit.
    if (opaque && seq.at(-1) === sel) {
      limit = Math.min(maxTabs, limit + 1);
      continue;
    }
    if (sel !== 'body') {
      const at = seq.indexOf(sel);
      if (at >= 0) { cycle = seq.slice(at); break; }
      tabOrder.push(sel);
      if (unfocused.get(sel) === style) {
        violations.push({
          criterion: '2.4.7', id: 'focus-not-visible', selector: sel,
          summary: 'Focused element shows no visible focus indicator',
          evidence: 'computed outline, box-shadow, border, background, colour and text-decoration of the element and its parent are unchanged on focus',
        });
      }
    }
    seq.push(sel);
  }
  if (!cycle || cycle.includes('body') || new Set(cycle).size >= total) return { violations, tabOrder };

  const inside = new Set(cycle);
  const escapes = async (key) => {
    for (let i = 0; i <= cycle.length; i++) {
      await page.keyboard.press(key);
      if (!inside.has((await current()).sel)) return true;
    }
    return false;
  };
  if (await escapes('Shift+Tab')) return { violations, tabOrder };
  await page.keyboard.press('Escape');
  if (await escapes('Tab')) return { violations, tabOrder };
  violations.push({
    criterion: '2.1.2', id: 'keyboard-trap',
    selector: await page.evaluate((sels) => window.__uxp.ancestor(sels), cycle),
    summary: 'Keyboard focus cannot leave this region',
    evidence: `Tab cycled ${cycle.join(', ')}; Shift+Tab and Escape stayed inside; ${total - inside.size} tabbable elements outside the region`,
  });
  return { violations, tabOrder };
}

function installPageHelpers() {
  // No outline-offset: Chromium's UA sheet moves it on link focus even under `outline: none`, masking a missing ring.
  const props = [
    'outlineStyle', 'outlineWidth', 'outlineColor', 'boxShadow', 'borderStyle', 'borderWidth', 'borderColor',
    'backgroundColor', 'color', 'textDecorationLine', 'textDecorationColor',
  ];
  const sel = (el) => {
    const parts = [];
    for (let n = el; ; n = n.parentElement) {
      const root = n.getRootNode();
      if (n === n.ownerDocument.body) return within(root, ['body', ...parts]);
      if (n.id && root.querySelectorAll(`#${CSS.escape(n.id)}`).length === 1) return within(root, [`#${CSS.escape(n.id)}`, ...parts]);
      const same = [...(n.parentElement ?? root).children].filter((c) => c.localName === n.localName);
      parts.unshift(same.length > 1 ? `${n.localName}:nth-of-type(${same.indexOf(n) + 1})` : n.localName);
      if (!n.parentElement) return within(root, parts);
    }
  };
  // A path inside a shadow root or a frame is prefixed with its host's, so it stays unique; it is for reading, not querySelector.
  const within = (root, parts) => {
    const host = root.host ?? root.defaultView?.frameElement;
    return host ? `${sel(host)} >>> ${parts.join(' > ')}` : parts.join(' > ');
  };
  // The parent too: a visually hidden input often draws its ring on its wrapper via :focus-within.
  const style = (el) => [el, el.parentElement ?? el.getRootNode().host ?? el].map((n) => {
    const cs = n.ownerDocument.defaultView.getComputedStyle(n);
    return props.map((p) => cs[p]).join('|');
  }).join('/');
  const focusable = 'a[href],button,input,select,textarea,summary,iframe,[tabindex],[contenteditable]';
  // Into open shadow roots and same-origin frames, since current() follows focus there; a container counts only its contents.
  const tabbable = (root = document) => [...root.querySelectorAll('*')].flatMap((el) => {
    const inner = el.shadowRoot ?? (el.localName === 'iframe' ? el.contentDocument : null);
    const self = el.matches(focusable) && !el.disabled && el.tabIndex >= 0 && el.getClientRects().length && !el.closest('[inert]')
      && !(inner && (el.localName === 'iframe' || el.shadowRoot.delegatesFocus));
    return [...(self ? [el] : []), ...(inner ? tabbable(inner) : [])];
  });
  window.__uxp = {
    sel,
    style,
    tabbable,
    current: async () => {
      // Two frames, so a focus ring with a transition has started to apply before it is read.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      let el = document.activeElement;
      // activeElement stops at a shadow host or an iframe while focus moves inside it.
      while (el?.shadowRoot?.activeElement || el?.contentDocument?.activeElement) el = el.shadowRoot?.activeElement ?? el.contentDocument.activeElement;
      if (!el || el === document.body || el === document.documentElement) return { sel: 'body', style: '', opaque: false };
      return { sel: sel(el), style: style(el), opaque: el.localName === 'iframe' || el.localName.includes('-') };
    },
    ancestor: (sels) => {
      if (sels.some((s) => s.includes('>>>'))) return sels[0];
      const els = sels.map((s) => document.querySelector(s));
      let a = els[0];
      while (a && !els.every((e) => a.contains(e))) a = a.parentElement;
      return a && a !== document.body ? sel(a) : 'body';
    },
  };
}

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {};
  const positional = [];
  const int = (v) => {
    if (!/^[0-9]+$/.test(v ?? '') || +v < 16 || +v > 10000) throw new UsageError();
    return +v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--width') opts.width = int(argv[++i]);
    else if (a === '--height') opts.height = int(argv[++i]);
    else if (a === '--color-scheme') {
      const v = argv[++i];
      if (v !== 'light' && v !== 'dark') throw new UsageError();
      opts.colorScheme = v;
    } else if (a.startsWith('-')) throw new UsageError();
    else positional.push(a);
  }
  if (positional.length !== 1) throw new UsageError();
  return { ...opts, url: positional[0] };
}

async function main() {
  const timeoutMs = 30_000;
  setTimeout(() => { console.error('outpost-ux-probe: timed out'); process.exit(1); }, timeoutMs * 2).unref();
  let lock;
  try {
    const opts = parseArgs(process.argv.slice(2));
    lock = await import(pathToFileURL(process.env.OUTPOST_UX_PROBE_LOCKDOWN).href);
    const pw = await import(pathToFileURL(process.env.OUTPOST_UX_PROBE_PLAYWRIGHT).href);
    const result = await probe({
      ...opts,
      chromium: pw.chromium ?? pw.default.chromium,
      openLocalPage: lock.openLocalPage,
      isSameOrigin: lock.isSameOrigin,
      RefusedError: lock.RefusedError,
      axeSource: readFileSync(process.env.OUTPOST_UX_PROBE_AXE, 'utf8'),
      timeoutMs,
    });
    // stdout to a pipe is async on darwin; exiting before the write drains truncates large JSON.
    process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
  } catch (e) {
    if (e instanceof UsageError) { console.error(USAGE); process.exit(2); }
    if (/Executable doesn't exist/.test(e.message)) {
      console.error('outpost-ux-probe: chromium missing — run `npx playwright install chromium` in the outpost checkout (a setup step; not granted inside sessions)');
      process.exit(4);
    }
    console.error(`outpost-ux-probe: ${e.message}`);
    process.exit(lock && e instanceof lock.RefusedError ? 3 : 1);
  }
}

// import.meta.url is the realpath, argv[1] the path as typed; they differ under a symlinked runtime dir.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
