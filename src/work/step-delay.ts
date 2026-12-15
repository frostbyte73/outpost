const MAX_DELAY_SEC = 7 * 24 * 3600;

// Plan-boundary check for a proposed step's delaySec.
export function delaySecError(v: unknown): string | null {
  if (v === undefined) return null;
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_DELAY_SEC
    ? null
    : `delaySec must be a whole number of seconds between 0 (no delay) and ${MAX_DELAY_SEC}`;
}

// A meta.wait's timer, in whole seconds, or undefined for a hold that waits on the user. Same
// ceiling as delaySec; the plan boundary refuses anything else (waitDurationError).
export function waitDurationSec(v: unknown): number | undefined {
  return Number.isInteger(v) && (v as number) > 0 ? Math.min(v as number, MAX_DELAY_SEC) : undefined;
}

export function waitDurationError(action: string | undefined, inputs: Record<string, unknown> | undefined): string | null {
  if (action !== 'meta.wait' || inputs?.duration_sec === undefined) return null;
  const v = inputs.duration_sec;
  return Number.isInteger(v) && (v as number) > 0 && (v as number) <= MAX_DELAY_SEC
    ? null
    : `meta.wait inputs.duration_sec must be a whole number of seconds between 1 and ${MAX_DELAY_SEC}; omit it to wait for the user`;
}

// Human-friendly start delay for the event body ("1h", "90m", "45s").
export function formatDelay(sec: number): string {
  if (sec >= 3600 && sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec >= 3600) return `${Math.round((sec / 3600) * 10) / 10}h`;
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60}m`;
  if (sec >= 60) return `${Math.round((sec / 60) * 10) / 10}m`;
  return `${sec}s`;
}
