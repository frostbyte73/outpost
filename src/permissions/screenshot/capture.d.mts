import type { BrowserType, Page } from '@playwright/test';

export class RefusedError extends Error {}

export const SCREENSHOT_NAME_RE: RegExp;

export interface OpenOptions {
  url: string;
  width?: number;
  height?: number;
  colorScheme?: 'light' | 'dark';
  chromium: BrowserType;
  timeoutMs?: number;
}

export interface CaptureOptions extends OpenOptions {
  out: string;
  fullPage?: boolean;
}

export interface RenderOptions {
  html: string;
  out: string;
  width?: number;
  height?: number;
  colorScheme?: 'light' | 'dark';
  chromium: BrowserType;
  timeoutMs?: number;
  /** A CSS selector: the PNG is the padded box around every visible match. */
  clip?: string;
}

export interface LocalPage {
  page: Page;
  origin: string;
  throwIfBlocked(): void;
  close(): Promise<void>;
}

export function isLocalUrl(raw: string, protocols?: ReadonlySet<string>): boolean;
export function isSameOrigin(raw: string, origin: string, protocols?: ReadonlySet<string>): boolean;
export function resolveOutputPath(arg: string | undefined, screenshotsDir: string): string;
export function writePngAtomic(target: string, buf: Buffer): void;
export function openLocalPage(opts: OpenOptions): Promise<LocalPage>;
export function capture(opts: CaptureOptions): Promise<string>;
export function renderHtml(opts: RenderOptions): Promise<string>;
