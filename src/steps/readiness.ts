// The engine, not the skill, fails a FAIL: it is the plan's failure, so it mustn't journal against the action.
const READINESS_ACTION = 'project.check-readiness';
const CHECKS = ['dependencies', 'feature-coverage', 'files', 'review-flags'];
const LEVELS = new Set(['ok', 'concern', 'fail']);

export interface ReadinessHalt { reason: string; journal: boolean }

interface Reason { check?: unknown; level?: unknown; detail?: unknown }

/** The failure a project.check-readiness output forces on its step; undefined when it should resolve. */
export function readinessHalt(action: string, output: string | undefined): ReadinessHalt | undefined {
  if (action !== READINESS_ACTION) return undefined;
  let parsed: { verdict?: unknown; reasons?: unknown } | undefined;
  try { parsed = output ? JSON.parse(output) : undefined; } catch { parsed = undefined; }
  if (!parsed || !Array.isArray(parsed.reasons)) return { reason: `${READINESS_ACTION} returned no readable verdict`, journal: true };
  const reasons = parsed.reasons as Reason[];
  // Outputs aren't schema-validated, so a skipped check or a misspelt level would otherwise pass.
  const checks = reasons.map((r) => r?.check).sort();
  if (checks.join() !== CHECKS.join()) return { reason: `${READINESS_ACTION} did not report each of the four checks exactly once`, journal: true };
  if (!reasons.every((r) => LEVELS.has(r.level as string))) return { reason: `${READINESS_ACTION} returned a reason level other than ok, concern or fail`, journal: true };
  const fails = reasons.filter((r) => r?.level === 'fail');
  const expected = fails.length ? 'FAIL' : reasons.some((r) => r?.level === 'concern') ? 'CONCERNS' : 'PASS';
  // A verdict that disagrees with its own reasons must not wave the build through.
  if (parsed.verdict !== expected) return { reason: `${READINESS_ACTION} returned verdict ${String(parsed.verdict)} but its reasons say ${expected}`, journal: true };
  if (expected !== 'FAIL') return undefined;
  const details = fails.map((r) => r.detail).filter((d): d is string => typeof d === 'string');
  return { reason: `readiness FAIL: ${details.join('; ') || 'no details given'}`, journal: false };
}
