import type { OrchestratedStep } from '../work/work-types.js';

export const UX_REVIEW = 'code.review-ux';

export function uxLensOn(step: Pick<OrchestratedStep, 'inputs'>): boolean {
  const lenses = step.inputs?.lenses;
  return Array.isArray(lenses) && lenses.includes('ux');
}
