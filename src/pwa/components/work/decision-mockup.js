// A mockup decision's passage: the rendered region it is about, or the whole screen behind it.

import { apiUrl } from '../../net/backend.js';
import { escapeHtml } from '../../util.js';

const enc = encodeURIComponent;

// The whole view sends the selector too, so the daemon renders the data-state section the region sits in
export function mockupImageUrl(fig) {
  const query = new URLSearchParams({ ...fig.params, select: fig.selector, ...(fig.whole ? { whole: '1' } : {}) });
  return apiUrl(`/api/work/jobs/${enc(fig.jobId)}/steps/${enc(fig.stepId)}/mockup/${enc(fig.screen)}.png?${query}`);
}

export function mockupFigureHtml(fig) {
  const label = fig.whole ? 'Just the region' : 'Whole screen';
  // The caption leads, so the swap control is on screen before the image is
  return `<figure class="dc-mock${fig.whole ? ' is-whole' : ''}">
    <figcaption class="dc-mock-cap">
      <span class="dc-where">${escapeHtml(fig.screen)}${fig.whole ? '' : ` · ${escapeHtml(fig.selector)}`}</span>
      <button type="button" class="o-btn o-btn--ghost sm" data-dc="screen">${label} <kbd class="o-kbd">f</kbd></button>
    </figcaption>
    <button type="button" class="dc-mock-frame" data-dc="screen" aria-label="${label}">
      <img data-dc-mock src="${escapeHtml(mockupImageUrl(fig))}" alt="${escapeHtml(`${fig.screen}${fig.whole ? '' : `, ${fig.selector}`}, as drawn`)}">
    </button>
  </figure>`;
}

// An image a later paint already replaced reports neither its load nor its failure
export function bindMockupImage(mount, { onLoad, onFail }) {
  const img = mount.querySelector('img[data-dc-mock]');
  if (!img) return;
  const live = (fn) => () => { if (mount.contains(img)) fn(); };
  img.addEventListener('error', live(onFail), { once: true });
  img.addEventListener('load', live(onLoad), { once: true });
}
