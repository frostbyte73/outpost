import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { embedFonts, type Fetcher } from '../../src/permissions/screenshot/fonts.js';

const GOOGLE_CSS = `/* cyrillic */
@font-face { font-family: 'Fraunces'; src: url(https://fonts.gstatic.com/s/fraunces/cyr.woff2) format('woff2'); }
/* latin */
@font-face { font-family: 'Fraunces'; src: url(https://fonts.gstatic.com/s/fraunces/latin.woff2) format('woff2'); }`;

function fakeFetch(calls: string[]): Fetcher {
  return async (url) => {
    calls.push(url);
    if (url.includes('fonts.googleapis.com') && url.includes('family=Fraunces')) return { ok: true, text: async () => GOOGLE_CSS, arrayBuffer: async () => new ArrayBuffer(0) };
    if (url.endsWith('latin.woff2')) return { ok: true, text: async () => '', arrayBuffer: async () => new TextEncoder().encode('WOFF').buffer as ArrayBuffer };
    return { ok: false, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
  };
}

describe('embedFonts', () => {
  it('inlines the latin subset of each named family, caches it, and reports the ones it cannot find', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fonts-'));
    const html = `<html><head><style>:root { --font-family-display: "Fraunces", serif; --font-family-body: "Nope Sans", -apple-system, sans-serif; --font-size-body: 16px; }</style></head><body></body></html>`;
    const calls: string[] = [];

    const first = await embedFonts(html, dir, fakeFetch(calls));
    expect(first.missing).toEqual(['Nope Sans']);
    expect(first.html).toContain(`data:font/woff2;base64,${Buffer.from('WOFF').toString('base64')}`);
    expect(first.html).not.toContain('cyr.woff2');
    expect(calls.some((u) => u.includes('apple'))).toBe(false);
    expect(readdirSync(dir)).toEqual(['fraunces.css']);

    calls.length = 0;
    const again = await embedFonts(html, dir, fakeFetch(calls));
    expect(again.html).toBe(first.html);
    expect(calls).toEqual([]);
  });

  it('ignores weight and style keywords, and retries a family whose fetch failed on the network', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fonts-'));
    const html = `<style>:root { --font-weight-medium: medium; --font-style-alt: oblique; --font-family-body: "Fraunces", serif; }</style>`;
    const calls: string[] = [];
    let down = true;
    const flaky: Fetcher = async (url, init) => {
      if (down) throw new Error('ENOTFOUND');
      return fakeFetch(calls)(url, init);
    };

    const offline = await embedFonts(html, dir, flaky);
    expect(offline.missing).toEqual(['Fraunces']);
    down = false;
    const online = await embedFonts(html, dir, flaky);
    expect(online.missing).toEqual([]);
    expect(calls.some((u) => /medium|oblique/.test(u))).toBe(false);
  });
});
