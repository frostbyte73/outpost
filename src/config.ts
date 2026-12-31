import { homedir } from 'node:os';
import { join } from 'node:path';

export interface DaemonConfig {
  runtimeDir: string;
  projectsRoot: string;
  httpsPort: number;
  httpPort: number | null;
  hookPort: number;
  host: string | undefined;
  bindAddress: string | undefined;
  certPath: string | undefined;
  keyPath: string | undefined;
  approvalTimeoutMs: number;
  allowlistPath: string | undefined;
  vapidPath: string;
  pushSubscriptionsPath: string;
  stopHookThresholdMs: number;
  pushTtlSeconds: number;
  peerOrigins: string[];
  sessionHost: boolean;
  // Under the session host, how long an open gate waits on the wall clock, daemon restarts included
  gateTimeoutS: number;
}

// Exact origins only: the tailnet is the sole auth boundary.
export function parsePeerOrigins(raw: string | undefined, warn: (msg: string) => void): string[] {
  const out = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const entry = part.trim().replace(/\/$/, '');
    if (!entry) continue;
    let url: URL | undefined;
    try { url = new URL(entry); } catch { /* reported below */ }
    const httpish = url?.protocol === 'https:' || url?.protocol === 'http:';
    if (!url || !httpish || url.origin !== entry) {
      const hint = httpish ? ` (did you mean ${url!.origin}?)` : '';
      warn(`OUTPOST_PEER_ORIGINS: ignoring ${JSON.stringify(part.trim())} — must be an exact http(s)://host[:port] origin${hint}`);
      continue;
    }
    out.add(entry);
  }
  return [...out];
}

function readPort(envName: string, defaultValue: number): number {
  const raw = process.env[envName];
  if (raw === undefined) return defaultValue;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${envName} must be an integer in [1, 65535], got ${JSON.stringify(raw)}`);
  }
  return n;
}

function readPortOrDisabled(envName: string): number | null {
  const raw = process.env[envName];
  if (raw === undefined || raw === '') return 8080;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`${envName} must be an integer in [0, 65535] (0 disables), got ${JSON.stringify(raw)}`);
  }
  return n === 0 ? null : n;
}

function readMs(envName: string, defaultValue: number): number {
  const raw = process.env[envName];
  if (raw === undefined) return defaultValue;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${envName} must be a non-negative number, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function readPositiveInt(envName: string, defaultValue: number): number {
  const raw = process.env[envName];
  if (raw === undefined) return defaultValue;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${envName} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

// A card closes a second before its gate, so a tiny budget leaves no card at all; past ~24.8 days a setTimeout overflows and fires at once
function readGateTimeoutS(): number {
  const s = readPositiveInt('OUTPOST_GATE_TIMEOUT_S', 3600);
  if (s < 60 || s > 86_400) throw new Error(`OUTPOST_GATE_TIMEOUT_S must be between 60 and 86400, got ${s}`);
  return s;
}

export function loadConfig(): DaemonConfig {
  const runtimeDir = process.env.OUTPOST_RUNTIME_DIR ?? join(homedir(), '.outpost');
  return {
    runtimeDir,
    projectsRoot: process.env.OUTPOST_PROJECTS_ROOT ?? join(homedir(), '.claude', 'projects'),
    httpsPort: readPort('OUTPOST_HTTPS_PORT', 8443),
    httpPort: readPortOrDisabled('OUTPOST_HTTP_PORT'),
    hookPort: readPort('OUTPOST_HOOK_PORT', 8444),
    host: process.env.OUTPOST_HOST,
    bindAddress: process.env.OUTPOST_BIND_ADDRESS,
    certPath: process.env.OUTPOST_CERT_PATH,
    keyPath: process.env.OUTPOST_KEY_PATH,
    approvalTimeoutMs: readMs('OUTPOST_APPROVAL_TIMEOUT_MS', 10 * 60 * 1000),
    allowlistPath: process.env.OUTPOST_ALLOWLIST_PATH,
    vapidPath: process.env.OUTPOST_VAPID_PATH ?? join(runtimeDir, 'vapid.json'),
    pushSubscriptionsPath: process.env.OUTPOST_PUSH_SUBS_PATH ?? join(runtimeDir, 'push-subscriptions.json'),
    stopHookThresholdMs: readMs('OUTPOST_STOP_THRESHOLD_MS', 30 * 1000),
    pushTtlSeconds: readPositiveInt('OUTPOST_PUSH_TTL_SECONDS', 60),
    peerOrigins: parsePeerOrigins(process.env.OUTPOST_PEER_ORIGINS, (m) => console.warn(`[config] ${m}`)),
    sessionHost: !['0', 'false'].includes(process.env.OUTPOST_SESSION_HOST ?? ''),
    gateTimeoutS: readGateTimeoutS(),
  };
}
