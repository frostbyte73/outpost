// Env names a runtime sets itself to aim a session's gate and hooks; a copy inherited from the daemon's own env must never reach a session.
export const RESERVED_SESSION_ENV: readonly string[] = [
  'DAEMON_AUTH', 'DAEMON_HOST',
  'OUTPOST_HOOK_PORT', 'OUTPOST_HOOK_SOCK', 'OUTPOST_HOOK_LAUNCH', 'OUTPOST_HOOK_CURL_TIMEOUT_S',
  'OUTPOST_CURSOR_SESSION', 'CURSOR_DATA_DIR', 'CURSOR_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
];

export const MCP_HEADER_ENV_PREFIX = 'OUTPOST_MCP_HEADER_';

// The daemon's env minus anything that would aim a session's gate or hooks.
export function baseSessionEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || RESERVED_SESSION_ENV.includes(k) || k.startsWith(MCP_HEADER_ENV_PREFIX)) continue;
    out[k] = v;
  }
  return out;
}
