import type { BrowserType, Page } from '@playwright/test';
import type { LocalPage, OpenOptions, RefusedError } from '../screenshot/capture.mjs';

export interface ProbeOptions {
  url: string;
  chromium: BrowserType;
  openLocalPage(opts: OpenOptions): Promise<LocalPage>;
  isSameOrigin(raw: string, origin: string): boolean;
  RefusedError: typeof RefusedError;
  axeSource: string;
  width?: number;
  height?: number;
  colorScheme?: 'light' | 'dark';
  timeoutMs?: number;
  maxTabs?: number;
}

export interface Violation {
  criterion: string | null;
  id: string;
  selector: string;
  summary: string;
  evidence: string;
}

export interface PageProbeResult {
  violations: Violation[];
  tabOrder: string[];
}

export interface ProbeResult extends PageProbeResult {
  url: string;
}

export function probe(opts: ProbeOptions): Promise<ProbeResult>;

export function probePage(page: Page, opts: { axeSource: string; maxTabs?: number }): Promise<PageProbeResult>;
