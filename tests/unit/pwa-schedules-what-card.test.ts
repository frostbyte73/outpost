// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
// @ts-expect-error PWA modules are plain JS; tests import them at runtime.
import { renderWhatCard } from '../../src/pwa/components/schedules/what-card.js';

const noop = () => {};

function renderPromptView(prompt: string) {
  const what = { kind: 'prompt', prompt, cwd: '/repo' };
  return renderWhatCard({ id: 's1', what }, { whatToRun: what }, { what: false }, noop, noop);
}

describe('the what-to-run card', () => {
  it('shows a prompt in an element that keeps its line breaks', () => {
    const prompt = 'Report on yesterday.\n\nWhere the data lives:\n- Logs: Datadog\n- Metrics: thanos';
    const view = renderPromptView(prompt).querySelector('.sched-prompt-view');
    expect(view).not.toBeNull();
    expect(view!.textContent).toBe(prompt);
  });

  it('styles the prompt view to preserve whitespace', () => {
    const css = readFileSync('src/pwa/css/surfaces/schedules.css', 'utf8');
    const rule = css.match(/\.sched-prompt-view\s*\{([^}]*)\}/);
    expect(rule?.[1]).toMatch(/white-space:\s*pre-wrap/);
  });
});
