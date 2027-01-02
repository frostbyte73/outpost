import { connect } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, statSync, createReadStream, readdirSync, readFileSync } from 'node:fs';
import { Allowlist, type AllowlistConfig } from './permissions/allowlist.js';
import { loadRuntimePermissionGroups } from './permissions/permission-groups-loader.js';
import { ProjectRegistry, projectsImport } from './storage/project-registry.js';
import {
  PermissionConfigStore, allowlistImport, approvalModesImport, permissionGroupsImport,
} from './storage/permission-config-store.js';
import { ApprovalQueue, restoredDecisionTurn } from './permissions/approvals.js';
import { PermissionRequests } from './permissions/permission-requests.js';
import { PermissionRequestsStore } from './storage/permission-requests-store.js';
import { SessionStore } from './session/session-store.js';
import { SessionMetaStore, sessionMetaImport } from './session/session-meta-store.js';
import { SessionManager } from './session/session-manager.js';
import { SessionShell } from './session/shell-exec.js';
import { Server } from './server.js';
import { HookServer } from './permissions/hook-server.js';
import { handleMcpRequest, OUTPOST_MCP_TOOLS } from './mcp-server.js';
import { discoverTailscaleEnv } from './tailscale.js';
import { JobQueue, jobsImport } from './work/work-queue.js';
import { serializeJob } from './work/job-liveness.js';
import { JournalStore, journalImport } from './storage/journal-store.js';
import { LinearWriter } from './integrations/linear-writer.js';
import { PrWatcher } from './integrations/pr-watcher.js';
import { PrFilePatches } from './integrations/pr-file-patches.js';
import { UserPrsWatcher, userPrsImport } from './integrations/user-prs-watcher.js';
import { ReviewIntake } from './integrations/review-intake.js';
import { WorkEngine } from './work/engine.js';
import { LaunchGovernor } from './work/launch-governor.js';
import { heldLaunchUnits } from './work/launch-units.js';
import { createOutpostDispatch } from './work/outpost-mcp.js';
import { createDecisionIntake } from './decisions/intake.js';
import { DecisionStore } from './decisions/store.js';
import { createDecisionGuard, createDraftAdapters, ENFORCED_KINDS } from './decisions/drafts.js';
import { createDecisionApplier } from './decisions/apply.js';
import { createDecisionBroadcaster } from './decisions/snapshot.js';
import { rebaseOpenPlan } from './decisions/plan-edits.js';
import { registerDecisionRoutes } from './routes/decisions.js';
import type { JobRecord } from './work/work-types.js';
import { ensureActionsInstalled, bundledRepoDir } from './actions/install.js';
import { installScreenshotTool, screenshotsDir } from './permissions/screenshot/install.js';
import { renderTile } from './permissions/screenshot/render-tile.js';
import { installUxProbeTool } from './permissions/ux-probe/install.js';
import { ClaudeRuntime } from './runtime/claude/runtime.js';
import { ClaudeTranscripts } from './runtime/claude/transcripts.js';
import { codexVersion, resolveCodexBin } from './runtime/codex/bin.js';
import { CodexRuntime } from './runtime/codex/runtime.js';
import { cursorVersion, resolveCursorBin } from './runtime/cursor/bin.js';
import { CursorRuntime } from './runtime/cursor/runtime.js';
import { loadAcpAgents, type AcpAgentConfig } from './runtime/acp/config.js';
import { registerRuntimesRoutes } from './routes/runtimes.js';
import { ClaudeModelList, isModelId } from './runtime/claude/models.js';
import { RuntimeLoginFlows } from './integrations/runtime-login.js';
import { AcpRuntime } from './runtime/acp/runtime.js';
import { findOnPath } from './runtime/bin.js';
import { JsonlTranscripts } from './runtime/jsonl-transcripts.js';
import { resolveRuntime, RuntimeRegistry } from './runtime/registry.js';
import { CompositeTranscripts } from './runtime/transcripts.js';
import { mergeMcpServers } from './integrations/mcp-config.js';
import { pruneNdjsonLogs } from './runtime/event-ndjson.js';
import { ActionsStore, actionsImport } from './storage/actions-store.js';
import { ActionEditsStore, actionEditsImport } from './storage/action-edits-store.js';
import { InteractiveStore, interactiveImport } from './session/interactive-store.js';
import { ActionRegistry } from './actions/index.js';
import { actionDirFor } from './actions/registry.js';
import type { PermissionGroupMap } from './actions/types.js';
import { createRuntimeHost, denyingResolver, pushConversationalNeedsYou, summarizeToolInput } from './runtime/daemon-host.js';
import type { RuntimeHost, StatuslineUsage } from './runtime/types.js';
import { type ApprovalMode, ApprovalModeStore } from './permissions/approval-mode.js';
import { RecurrenceTracker } from './storage/recurrence-tracker.js';
import { WorktreeManager } from './git/worktree-manager.js';
import { loadOrCreateVapid, vapidImport } from './push-keys.js';
import { SubscriptionStore, pushSubscriptionsImport } from './push-subscriptions.js';
import { PushSender } from './push-sender.js';
import { StopHookTracker } from './storage/stop-hook-tracker.js';
import { UsagePoller, type AccountUsageSnapshot } from './integrations/usage-poller.js';
import { loadConfig } from './config.js';
import { HostClient } from './host-client/client.js';
import { hostPaths } from './host/paths.js';
import { McpCalls } from './host-client/mcp-calls.js';
import { CARD_LEAD_MS, RemoteRuntimes } from './host-client/remote-runtime.js';
import { loadEnvFile } from './env-file.js';
import { bootStore, type BootedStore } from './db/lease.js';
import { runImports } from './db/store.js';
import { parseJsonObject } from './routes/util.js';
import { handleNotificationsMessage, handleSessionMessage } from './ws/client-messages.js';
import { uploadsRootFor } from './session/attachments.js';
import { registerGitRoutes } from './routes/git.js';
import { registerJobsRoutes } from './routes/jobs.js';
import { registerSessionsRoutes } from './routes/sessions.js';
import { registerFileRoutes } from './routes/files.js';
import { registerAuthorDraftRoutes } from './routes/author-drafts.js';
import { registerMockupRoutes, renderStepMockup } from './routes/mockups.js';
import { registerProjectsRoutes } from './routes/projects.js';
import { registerPushRoutes } from './routes/push.js';
import { registerMetaRoutes, createGroupApplier } from './routes/meta.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerScreenshotRoutes } from './routes/screenshots.js';
import { McpLoginFlows } from './integrations/mcp-login.js';
import { ClaudeLoginFlows } from './integrations/claude-login.js';
import { McpConnectorList, mcpConnectorsImport } from './integrations/mcp-connectors.js';
import { McpExpiryWatcher } from './integrations/mcp-expiry-watcher.js';
import { registerActionsRoutes, type ActionsRoutesHandlers } from './routes/actions.js';
import { autoRevertIfRegressed, registerActionRevisionsRoutes } from './routes/action-revisions.js';
import { registerScheduleEditRoutes } from './routes/schedule-edits.js';
import { killScripts, runScript, scriptTimeoutMs } from './schedules/script-runner.js';
import { homeOrKnownCwd } from './git/known-cwd.js';
import { PreferencesStore, preferencesImport } from './storage/preferences-store.js';
import { SessionSeenStore, sessionSeenImport } from './storage/session-seen-store.js';
import { registerPreferencesRoutes } from './routes/preferences.js';
import { registerUpdateRoutes } from './routes/update.js';
import { Updater, isSupervised } from './update/updater.js';
import { HostRestarter, kickstartHost } from './update/host-restart.js';
import { HOST_VERSION } from './host/protocol.js';
import { registerEvalsRoutes } from './routes/evals.js';
import { RunsStore, runsImport } from './storage/runs-store.js';
import { ActionRunsStore, actionRunsImport, type ActionRunRecord } from './storage/action-runs-store.js';
import { DenialsStore, denialsImport } from './storage/denials-store.js';
import { ActionRevisionsStore, actionRevisionsImport } from './storage/action-revisions-store.js';
import { PermissionGroupRevisionsStore, permissionGroupRevisionsImport } from './storage/permission-group-revisions-store.js';
import { ActionRunLedger } from './work/action-run-ledger.js';
import { BlobStore, runBlobsImport } from './storage/blob-store.js';
import { CODE_ROUND_ACTIONS } from './work/action-run-links.js';
import { diffSince, reconcileSnapshotRefs, snapshotWorktree } from './eval/run-output.js';
import { EvalSessions } from './eval/eval-sessions.js';
import { handleEvalMcp } from './eval/eval-mcp.js';
import { BaselineCache, EvalStore, evalsImport, type EvalRecord } from './eval/eval-store.js';
import type { EvalOutcome } from './eval/eval-verdict.js';
import { EvalQueue, newEvalRecord, runEval } from './eval/run-eval.js';
import { claudeJudge } from './eval/judge.js';
import { replayRun, sweepEvalScratch } from './eval/replay-runner.js';
import { killOneShots } from './runtime/claude/once.js';
import { spentRunIds } from './actions/revision-stats.js';
import { execFile } from 'node:child_process';
import { UsageLedger, usageLedgerImport } from './integrations/usage-ledger.js';
import { createRunsCapture, type ScheduleRunContext } from './storage/runs-capture.js';
import { registerRunsRoutes } from './routes/runs.js';
import { SchedulesStore, schedulesImport } from './schedules/schedules-store.js';
import { ScheduleEditsStore } from './schedules/schedule-edits-store.js';
import { seedBuiltinSchedules } from './schedules/setup-schedules.js';
import { whatLabel, type Trigger, type What } from './schedules/types.js';
import { Scheduler, SkipRun } from './schedules/scheduler.js';
import { TokenScheduler } from './schedules/token-scheduler.js';
import { registerSchedulesRoutes } from './routes/schedules.js';
import { createGuardProviders, createInlineDeps, createRoutingDeps, createSpawnDeps } from './schedules/wiring.js';
import { NativeHandlerRegistry } from './schedules/native-handlers.js';
import { EnvelopeEnricherRegistry } from './schedules/schedule-envelope.js';
import { buildImprovementPack, parsePackOpts, selectActionToImprove } from './actions/improvement-pack.js';
import allowlistDefault from '../config/allowlist.default.json' with { type: 'json' };
import permissionGroupsDefault from '../config/permission-groups.default.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };

// Source `<runtimeDir>/.env` before anything reads process.env: launchd strips shell
// env, so this is how subprocesses (gh pr view, etc.) see GITHUB_TOKEN. plist > .env > defaults.
const PRELOAD_RUNTIME_DIR = process.env.OUTPOST_RUNTIME_DIR ?? join(homedir(), '.outpost');
const envFilePath = join(PRELOAD_RUNTIME_DIR, '.env');
const envFileLoaded = loadEnvFile(envFilePath);
if (envFileLoaded > 0) {
  console.log(`[daemon] loaded ${envFileLoaded} env var${envFileLoaded === 1 ? '' : 's'} from ${envFilePath}`);
}

const config = loadConfig();
const RUNTIME_DIR = config.runtimeDir;
mkdirSync(RUNTIME_DIR, { recursive: true });

// The launchd host only ever serves ~/.outpost, so its agent counts for no other runtime dir; anywhere else (npm run host) it must already be listening
const hostAgentInstalled = RUNTIME_DIR === join(homedir(), '.outpost')
  && existsSync(join(homedir(), 'Library', 'LaunchAgents', `${process.env.OUTPOST_HOST_PLIST_LABEL ?? `local.outpost.host.${userInfo().username}`}.plist`));
const SESSION_HOST = config.sessionHost && (hostAgentInstalled || await hostListening(hostPaths(RUNTIME_DIR).sockPath));
console.log(`[daemon] sessions run ${SESSION_HOST ? 'in the session host' : config.sessionHost ? 'in-process (no session host installed or listening)' : 'in-process (OUTPOST_SESSION_HOST off)'}`);

function hostListening(sockPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(sockPath);
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(300, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

// PWA reads this via /api/info so the countdown UI matches the server's expiry deadline. Under the host it is the gate budget the host enforces.
const APPROVAL_TIMEOUT_MS = SESSION_HOST ? config.gateTimeoutS * 1000 : config.approvalTimeoutMs;
const RUNTIME_LOG_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
// Read before main() exports its own OUTPOST_API_URL
const SUPERVISED = isSupervised();
const REPO_ACTIONS_DIR = join(bundledRepoDir(SRC_DIR), 'actions');
const PWA_DIR = join(SRC_DIR, 'pwa');
// Legacy global allowlist, read once per runtime dir by allowlistImport.
const ALLOWLIST_PATH = config.allowlistPath ?? join(SRC_DIR, '..', 'config', 'allowlist.json');

// Legacy runtime permission groups, read once per runtime dir by permissionGroupsImport.
const PERMISSION_GROUPS_PATH = join(SRC_DIR, '..', 'config', 'permission-groups.json');
const PERMISSION_GROUPS_SEEDED_PATH = join(SRC_DIR, '..', 'config', 'permission-groups.seeded.json');

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

function contentTypeFor(filePath: string): string {
  if (filePath.endsWith('manifest.json')) return 'application/manifest+json';
  const dot = filePath.lastIndexOf('.');
  const ext = dot === -1 ? '' : filePath.slice(dot).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

export function servePwa(server: Server, pwaDir: string): void {
  const root = resolvePath(pwaDir);
  server.routeFallback('GET', (req, res) => {
    let urlPath = req.url ?? '/';
    const q = urlPath.indexOf('?');
    if (q !== -1) urlPath = urlPath.slice(0, q);
    if (urlPath === '/' || urlPath === '') urlPath = '/index.html';

    let decoded: string;
    try { decoded = decodeURIComponent(urlPath); } catch { res.statusCode = 400; res.end(); return; }
    const target = resolvePath(root, '.' + decoded);
    if (!target.startsWith(root + '/') && target !== root) {
      res.statusCode = 404; res.end(); return;
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      res.statusCode = 404; res.end(); return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', contentTypeFor(target));
    res.setHeader('cache-control', 'no-cache, must-revalidate');
    createReadStream(target).pipe(res);
  });
}

async function main() {
  let store: BootedStore;
  try {
    store = await bootStore(RUNTIME_DIR, process.env);
  } catch (err) {
    console.error(`[store] ${(err as Error).message}`);
    process.exit(1);
  }
  runImports(store.db, [preferencesImport(RUNTIME_DIR), sessionSeenImport(RUNTIME_DIR), jobsImport(RUNTIME_DIR),
    sessionMetaImport(RUNTIME_DIR), interactiveImport(RUNTIME_DIR), schedulesImport(RUNTIME_DIR),
    actionsImport(RUNTIME_DIR), actionRevisionsImport(RUNTIME_DIR), actionEditsImport(RUNTIME_DIR),
    permissionGroupRevisionsImport(RUNTIME_DIR), runBlobsImport(RUNTIME_DIR), runsImport(RUNTIME_DIR),
    actionRunsImport(RUNTIME_DIR), journalImport(RUNTIME_DIR), denialsImport(RUNTIME_DIR), projectsImport(RUNTIME_DIR),
    permissionGroupsImport(PERMISSION_GROUPS_PATH, PERMISSION_GROUPS_SEEDED_PATH),
    allowlistImport(ALLOWLIST_PATH, join(RUNTIME_DIR, 'allowlists')),
    approvalModesImport(join(RUNTIME_DIR, 'approval-modes.json')),
    vapidImport(config.vapidPath), pushSubscriptionsImport(config.pushSubscriptionsPath), usageLedgerImport(RUNTIME_DIR),
    userPrsImport(RUNTIME_DIR), mcpConnectorsImport(RUNTIME_DIR), evalsImport(RUNTIME_DIR)]);
  console.log(`[store] ${store.backend.kind} lease epoch ${store.lease.epoch}`);

  // Tailscale discovery failure is non-fatal; the loopback listener is the floor.
  let tsEnv: { certPath: string; keyPath: string; hostname: string; ipv4: string } | null = null;
  if (config.certPath && config.keyPath && config.host) {
    tsEnv = {
      certPath: config.certPath,
      keyPath: config.keyPath,
      hostname: config.host,
      ipv4: config.bindAddress ?? '127.0.0.1',
    };
  } else {
    try {
      tsEnv = discoverTailscaleEnv({ certDir: RUNTIME_DIR });
    } catch (e) {
      console.warn(`[daemon] tailnet listener disabled: ${(e as Error).message}`);
      tsEnv = null;
    }
  }
  const httpsUrl = tsEnv ? `https://${config.host ?? tsEnv.hostname}:${config.httpsPort}` : null;
  let publicOrigin: string | null = null;
  // OUTPOST_HOST is unvalidated, and a bad one must cost the push its backend stamp, not the boot.
  try {
    if (httpsUrl) publicOrigin = new URL(httpsUrl).origin;
  } catch {
    console.warn(`[daemon] ${httpsUrl} is not a valid origin; pushes go out without a backend`);
  }

  if (config.httpPort === null && !tsEnv) {
    console.error('[daemon] no listeners configured: set OUTPOST_HTTP_PORT (default 8080) or configure Tailscale/cert overrides');
    process.exit(1);
  }

  // Every spawned session inherits process.env (runtime/claude/runtime.ts merges it under its own
  // per-session vars), so exporting the loopback base URL here is what makes
  // $OUTPOST_API_URL resolvable inside action steps — they POST back to the daemon
  // (e.g. write.add-project registering a fresh clone) and have no other way to
  // learn the port.
  if (config.httpPort !== null) {
    process.env.OUTPOST_API_URL = `http://127.0.0.1:${config.httpPort}`;
  }
  // The grant is only as safe as PATH: no read session may write any dir on it, before or after this one.
  try {
    process.env.PATH = [installScreenshotTool(RUNTIME_DIR, bundledRepoDir(SRC_DIR)), process.env.PATH].filter(Boolean).join(':');
    // Only after this boot's install: the probe imports the lockdown that call just wrote.
    try {
      installUxProbeTool(RUNTIME_DIR, bundledRepoDir(SRC_DIR));
    } catch (e) {
      console.warn('[daemon] outpost-ux-probe not installed, accessibility probe unavailable:', (e as Error).message);
    }
  } catch (e) {
    console.warn('[daemon] outpost-screenshot not installed, screenshots unavailable:', (e as Error).message);
  }

  const secret = randomBytes(32).toString('hex');
  const evalSecret = randomBytes(32).toString('hex');
  const HOOK_PORT = config.hookPort;
  const projectsRoot = config.projectsRoot;
  const daemonMcpServers = {
    outpost: { type: 'http' as const, url: `http://127.0.0.1:${HOOK_PORT}/mcp`, headers: { 'X-Daemon-Auth': secret } },
  };
  let runtimeHost: RuntimeHost | undefined;
  const daemonHost = config.host ?? tsEnv?.hostname ?? '127.0.0.1';
  const runtime = new ClaudeRuntime({
    host: () => runtimeHost!,
    mcpServers: daemonMcpServers,
    approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
    daemonAuthSecret: secret,
    daemonHost,
    hookPort: config.hookPort,
    transcripts: new ClaudeTranscripts(projectsRoot),
  });
  const codexBin = resolveCodexBin();
  const codexVer = codexBin ? codexVersion(codexBin) : null;
  console.log(codexVer ? `[daemon] codex ${codexVer} at ${codexBin}` : '[daemon] codex not installed; actions set to run on it are refused');
  const codexTranscripts = new JsonlTranscripts(join(RUNTIME_DIR, 'transcripts', 'codex'));
  const nativeIds = {
    read: (id: string) => sessionStore.readNativeSessionId(id),
    write: (id: string, nativeId: string) => sessionStore.writeNativeSessionId(id, nativeId),
  };
  const codex = new CodexRuntime({
    bin: codexVer ? codexBin : null,
    host: () => runtimeHost!,
    mcpServers: () => mergeMcpServers(daemonMcpServers),
    approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
    daemonAuthSecret: secret,
    hookPort: HOOK_PORT,
    transcripts: codexTranscripts,
    nativeIds,
    actionBody: (name) => actionRegistry.getAction(name)?.body,
  });
  const cursorBin = resolveCursorBin();
  const cursorVer = cursorBin ? cursorVersion(cursorBin) : null;
  console.log(cursorVer ? `[daemon] cursor ${cursorVer} at ${cursorBin}` : '[daemon] cursor not installed; actions set to run on it are refused');
  const cursorTranscripts = new JsonlTranscripts(join(RUNTIME_DIR, 'transcripts', 'cursor'));
  const cursor = new CursorRuntime({
    bin: cursorVer ? cursorBin : null,
    host: () => runtimeHost!,
    mcpServers: () => mergeMcpServers(daemonMcpServers),
    approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
    daemonAuthSecret: secret,
    hookPort: HOOK_PORT,
    runtimeDir: RUNTIME_DIR,
    transcripts: cursorTranscripts,
    nativeIds,
    actionBody: (name) => actionRegistry.getAction(name)?.body,
  });
  const acpAgentsPath = join(RUNTIME_DIR, 'acp-agents.json');
  const buildAcpRuntime = (agent: AcpAgentConfig): AcpRuntime => {
    const bin = findOnPath(agent.command);
    console.log(bin ? `[daemon] acp:${agent.id} at ${bin}` : `[daemon] acp:${agent.id} not installed; actions set to run on it are refused`);
    return new AcpRuntime({
      agent,
      bin,
      host: () => runtimeHost!,
      mcpServers: () => mergeMcpServers(daemonMcpServers),
      transcripts: new JsonlTranscripts(join(RUNTIME_DIR, 'transcripts', `acp-${agent.id}`)),
      nativeIds,
      actionBody: (name) => actionRegistry.getAction(name)?.body,
    });
  };
  const acpRuntimes = loadAcpAgents(acpAgentsPath).map(buildAcpRuntime);
  const runtimeLogDir = join(RUNTIME_DIR, 'runtime-logs');
  // Both agents start together at login, so a first attach that misses the host retries well inside a spawn's attach wait
  const hostClient = SESSION_HOST
    ? new HostClient({ runtimeDir: RUNTIME_DIR, db: store.db, retryMs: 2000, onProtocolMismatch: () => hostRestarter?.onProtocolMismatch() })
    : undefined;
  const remote = hostClient && new RemoteRuntimes({
    client: hostClient, host: () => runtimeHost!, actionBody: (n) => actionRegistry.getAction(n)?.body, nativeId: nativeIds.read, logDir: runtimeLogDir,
    boot: { daemon_auth: secret, hook_port: HOOK_PORT, daemon_host: daemonHost, approval_timeout_ms: APPROVAL_TIMEOUT_MS, claude_projects_root: projectsRoot },
    queue: () => queue,
    onHello: (ids, busy) => onHostHello(ids, busy),
    onReplayDone: (active) => onHostReplayDone(active),
  });
  const runtimes = new RuntimeRegistry(runtime, [codex, cursor, ...acpRuntimes], remote?.wrap);
  const deliverActions = (actionsDir: string) => runtime.deliverActions(actionsDir);
  pruneNdjsonLogs(runtimeLogDir, RUNTIME_LOG_MAX_AGE_MS);
  setInterval(() => pruneNdjsonLogs(runtimeLogDir, RUNTIME_LOG_MAX_AGE_MS), 24 * 60 * 60 * 1000).unref();

  const outpostActionsDir = join(RUNTIME_DIR, 'actions');
  const readSkillMd = (action: string): string => {
    try { return readFileSync(join(actionDirFor(outpostActionsDir, action).dir, 'SKILL.md'), 'utf8'); }
    catch { return ''; }
  };
  // Assigned once the run ledger exists; a launch before then has no round to attach to.
  let captureRoundSnapshot: (sessionId: string, env: Record<string, string>) => void = () => {};
  let noteRoundOutput: (tool: string, args: Record<string, unknown>) => void = () => {};
  const actionsStore = new ActionsStore(store.db);
  const interactive = new InteractiveStore(store.db);
  const permissionConfig = new PermissionConfigStore(store.db);
  const permissionGroups = loadRuntimePermissionGroups(permissionConfig, permissionGroupsDefault as PermissionGroupMap);
  // Seed the bundled action defaults into ~/.outpost/actions before the registry
  // reads it — user-modified action dirs are left alone, so LiveKit-specific edits
  // survive upgrades and never touch the repo. The registry is rooted at this live
  // copy (NOT the repo) so user-authored/edited actions actually reach the catalog.
  const actionRevisionsStore = new ActionRevisionsStore(store.db);
  try { ensureActionsInstalled(bundledRepoDir(SRC_DIR), RUNTIME_DIR, deliverActions, actionRevisionsStore); }
  catch (e) { console.warn(`[work] seeding actions failed: ${(e as Error).message}`); }
  const actionRegistry = new ActionRegistry(outpostActionsDir, {
    permissionGroups,
  });
  // Tolerant load: the registry reads the user-editable ~/.outpost/actions, so one
  // stale/invalid action (e.g. a deprecated category left behind by an upgrade) must
  // not brick startup. load() populates every VALID action before it throws on the
  // invalid ones — catch, log which failed, and continue with what loaded.
  let loadedActionCount = 0;
  try {
    loadedActionCount = actionRegistry.load().actions;
  } catch (e) {
    loadedActionCount = actionRegistry.listActions().length;
    console.warn(`[work] action registry loaded with issues (skipped invalid entries):\n${(e as Error).message}`);
  }
  console.log(`[work] action registry: ${loadedActionCount} action${loadedActionCount === 1 ? '' : 's'}`);

  const evalSessions = new EvalSessions();
  const allowlist = new Allowlist(permissionConfig.seedGlobalOnce(allowlistDefault as AllowlistConfig), {
    store: permissionConfig, actionsStore, actionRegistry,
    preapprovedFor: (sessionId) => engine.preapprovedRulesFor(sessionId),
  });
  // A card, restored ones included, must close before the host denies its gate, or an Approve could grant a call the host already timed out
  const gateBudgetMs = SESSION_HOST ? APPROVAL_TIMEOUT_MS - CARD_LEAD_MS : APPROVAL_TIMEOUT_MS;
  const queue = new ApprovalQueue({ timeoutMs: gateBudgetMs, db: store.db });
  const modes = new ApprovalModeStore(permissionConfig);
  const recurrence = new RecurrenceTracker();

  // The OUTPOST_VAPID_* pair shared by every daemon wins over the stored key.
  const vapid = loadOrCreateVapid(store.db, config.vapidPath);
  const pushStore = new SubscriptionStore(store.db);
  // Test-only CA pinning: lets e2e stand up a fake push service with a self-signed cert
  // without globally disabling cert verification. Lives at the daemon boundary because
  // production must use Node's default trust store.
  let pushAgent: import('node:https').Agent | undefined;
  const pushCaPath = process.env.OUTPOST_PUSH_CA_PATH;
  if (pushCaPath) {
    const { Agent } = await import('node:https');
    const { readFileSync } = await import('node:fs');
    pushAgent = new Agent({ ca: readFileSync(pushCaPath) });
    console.log(`[push] using pinned CA from ${pushCaPath}`);
  }
  const pushSender = new PushSender({
    store: pushStore,
    vapid,
    ttlSeconds: config.pushTtlSeconds,
    ...(pushAgent ? { agent: pushAgent } : {}),
    ...(publicOrigin ? { origin: publicOrigin } : {}),
  });
  console.log(`[daemon] push subscriptions: ${pushStore.list().length} loaded`);

  const projectRegistry = new ProjectRegistry(store.db);
  const worktreeManager = new WorktreeManager({ root: join(RUNTIME_DIR, 'worktrees'), projectsRoot });
  const sessionStore = new SessionStore({
    transcripts: new CompositeTranscripts(runtime.transcripts, [codexTranscripts, cursorTranscripts, ...acpRuntimes.map((r) => r.transcripts)]
      .map((t) => ({ root: t.root, reader: t })), new JsonlTranscripts(join(RUNTIME_DIR, 'transcripts'))),
    registry: projectRegistry,
    worktreeManager,
    meta: new SessionMetaStore(store.db),
    runtimeDir: RUNTIME_DIR,
    runtimeLogDir,
  });
  console.log(`[daemon] projects root: ${projectsRoot}`);

  function findSessionTitle(id: string): string | undefined {
    for (const p of sessionStore.listProjects()) {
      const s = p.sessions.find((x) => x.id === id);
      if (s) return s.title;
    }
    return undefined;
  }

  // Test-only event-log overrides; SessionManager applies production defaults if omitted.
  const eventLogMaxEvents = process.env.OUTPOST_EVENT_LOG_MAX_EVENTS
    ? Number(process.env.OUTPOST_EVENT_LOG_MAX_EVENTS)
    : undefined;
  const eventLogMaxAgeMs = process.env.OUTPOST_EVENT_LOG_MAX_AGE_MS
    ? Number(process.env.OUTPOST_EVENT_LOG_MAX_AGE_MS)
    : undefined;

  const stopTracker = new StopHookTracker({ thresholdMs: config.stopHookThresholdMs });

  // The turn-end bookkeeping Stop and StopFailure share — an API error ends a turn as finally as a
  // normal stop does. Mirrored onto the wire because the PWA's thinking strip is otherwise driven
  // purely by the model's own stream, so a client that misses the turn's terminal event keeps
  // spinning; it rides the event log, so a reconnect inside the replay window recovers it too.
  // The governor slot is freed before any stale-Stop / handoff logic: that must run even on a
  // stale Stop (which skips onSessionTurnEnded) and for orchestrator sessions (which
  // onSessionTurnEnded early-returns on), or a queued follow-up round would deadlock behind the
  // un-freed slot — and draining here lets any other job's queued launch fill it.
  function endTurn(sessionId: string): void {
    manager.markTurnEnded(sessionId);
    manager.broadcast(sessionId, { type: 'daemon_turn_end' });
    engine.releaseLaunchSlot(sessionId);
    rebroadcastJobLiveness(sessionId);
  }

  // A session that couldn't authenticate — at startup (its stderr, via SessionManager) or
  // mid-run (the StopFailure hook). Every session fails the same way once this lapses, so the
  // notification is tagged and the flag is idempotent — a queue of jobs discovering it in turn
  // produces one card, not one each.
  function noteAuthFailure(sessionId: string, message: string): void {
    const first = claudeLogin.failedSince() === null;
    claudeLogin.noteFailure();
    console.warn(`[auth] session ${sessionId} could not authenticate: ${message.trim()}`);
    if (!first) return;
    void pushSender.send({
      title: 'Claude needs re-authorizing',
      body: 'Sessions can\'t start until you sign in again. Tap to authorize from any device.',
      tag: 'claude-auth',
      data: { kind: 'claude-auth' },
    });
    try { notifyAll({ type: 'claude_auth_failed' }); } catch { /* pre-startup */ }
  }

  // Declared ahead of the SessionManager they recycle, because the dependency runs both ways: a
  // finished login reloads live sessions, and a session dying on a lapsed credential is what
  // tells claudeLogin there is anything to repair.
  const onReauthorized = (): void => {
    const { closed, deferred } = manager.reloadForReauth();
    if (closed.length || deferred.length) {
      console.log(`[auth] re-authorized — reloaded ${closed.length} session(s), ${deferred.length} deferred to end of turn`);
    }
    // Reloading only closes sessions; a job session whose turn died on the lapsed credential
    // has nothing that would ever send it another prompt. Resume those explicitly — after the
    // reload, so sendOrResume respawns them on the new credential.
    const resumed = engine.resumeAuthStalls();
    if (resumed) console.log(`[auth] re-authorized — resumed ${resumed} stalled job session(s)`);
  };
  const loginFlows = new McpLoginFlows(onReauthorized);
  const claudeLogin = new ClaudeLoginFlows(onReauthorized);

  const manager: SessionManager = new SessionManager({
    runtimes,
    runtimeRefusal: (id, runtimeId) => engine.sessionRuntimeRefusal(id, runtimeId),
    // The host writes each session's log from its spawn's log_dir
    runtimeLogDir: remote ? undefined : runtimeLogDir,
    sessionStore,
    eventLogMaxEvents,
    eventLogMaxAgeMs,
    worktreeManager,
    onLaunch: (sessionId, _cwd, env) => captureRoundSnapshot(sessionId, env),
    hasPendingApproval: (sessionId) => queue.listPending().some((a) => a.sessionId === sessionId && !a.agentId),
    onWorkingChange: (sessionId, working) => {
      try { notifyAll({ type: 'session_activity', sessionId, working }); } catch { /* pre-startup */ }
    },
    onAssistantReply: (sessionId, at) => {
      try { notifyAll({ type: 'session_activity', sessionId, lastReplyAt: at }); } catch { /* pre-startup */ }
    },
    // The mirror of the Stop hook's own rebroadcast below: a session starting a turn is a
    // liveness change no job mutation reports. A step resume writes its step BEFORE it
    // sends the prompt (resumeControllerRound's `run()`), so the broadcast that mutation
    // triggers still says the session is idle — and nothing follows it until the session
    // reports progress, which can be a whole turn later. Without this edge the PWA's inline
    // feed shows a woken controller as parked for that entire window.
    onTurnStart: (sessionId) => {
      stopTracker.recordTurnStart(sessionId);
      engine.noteTurnStart(sessionId);
      rebroadcastJobLiveness(sessionId);
    },
    onSessionRegistered: () => {
      // A session that got this far authenticated, so any recorded lapse is over — including
      // one repaired outside Outpost, which nothing else here would ever hear about.
      claudeLogin.clearFailure();
      // Trailing debounce: a burst of spawns (e.g. work orchestrator kicking off
      // multiple child sessions) coalesces into a single PWA refresh.
      scheduleSessionsChangedBroadcast();
    },
    onAuthFailure: (sessionId, message) => noteAuthFailure(sessionId, message),
    onSessionExit: (sessionId, code, exit) => {
      // Session-scoped allow rules die with the session's process.
      allowlist.clearSession(sessionId);
      // A crash / idle-reap fires no Stop hook, so the Stop-handler slot release never runs —
      // free any governor slot this session held here too (idempotent; a plain active.delete).
      engine.releaseLaunchSlot(sessionId);
      if (!exit.expected && manager.runtimeVersion(sessionId) !== sessionId) {
        engine.onRuntimeSwitched(sessionId, true);
      } else {
        if (engine.onSessionExit(sessionId, code, exit)) pushConversationalNeedsYou(engine, pushSender, sessionId);
      }
      if (exit.expected === 'runtime-switch') return;
      // Scheduler has no visibility into session completion on its own; a schedule-spawned
      // skill session (see createSpawnDeps.spawnSkillSession) finishing is exactly this event.
      // No-op (via findRunByRef) for any session the scheduler didn't spawn.
      const scheduleRun = schedulesStore.findRunByRef({ sessionId });
      const schedule = scheduleRun ? schedulesStore.get(scheduleRun.scheduleId) : undefined;
      void scheduler.completeRunByRef({ sessionId }, { outcome: code === 0 ? 'ok' : 'error' });
      // Covers ordinary completion (idle-reaped or crashed) — explicit archive/delete also
      // route through here via manager.close(), so runsCapture.onSessionEnd dedupes by sessionId.
      // Tag with schedule context (if this session was schedule-spawned) so it lands in the
      // ledger as kind:'sched' instead of a plain 'sess' row.
      captureSessionEnd(sessionId, schedule ? { id: schedule.id, name: schedule.name, skill: whatLabel(schedule.what) } : undefined);
      const kind = manager.getKind(sessionId);
      if (kind === 'action-edit' || kind === 'skill-edit') {
        if (kind === 'action-edit') {
          try { ensureActionsInstalled(bundledRepoDir(SRC_DIR), RUNTIME_DIR, deliverActions, actionRevisionsStore); }
          catch (e) { console.warn(`[work] post-edit re-symlink failed: ${(e as Error).message}`); }
          // Drop any action-edit tracking entry so the card stops showing a "review"
          // pill against a dead session. If the user already approved, the entry was
          // already cleared and this is a no-op.
          actionRoutes.dropEditForSession(sessionId);
        }
        try { notifyAll({ type: 'actions_changed' }); } catch { /* notifyAll not in scope yet during startup */ }
      }
      // A daemon shutdown closes builders too; an edit with a proposal is kept for the next boot's redraft.
      if (kind === 'schedule-edit' && !(exit.expected === 'shutdown' && scheduleRoutes.editFor(sessionId)?.proposal)) {
        // Same reasoning as the action-edit drop above: stop a dead builder session's
        // card from showing a stale "review" pill.
        const dropped = scheduleRoutes.dropEditForSession(sessionId);
        // If the builder exited/crashed/timed out before ever delivering a proposal, no
        // schedule_draft_ready was broadcast — the draft pane would spin on "Drafting…"
        // forever. Signal the failure so it can offer a way out. (A delivered proposal
        // means the user already has a draft to work with — don't fire.)
        if (dropped && !dropped.proposal) {
          try {
            notifyAll({ type: 'schedule_draft_failed', sessionId, reason: 'The schedule builder stopped before proposing a draft.' });
          } catch { /* notifyAll not in scope yet during startup */ }
        }
      }

      rebroadcastJobLiveness(sessionId);
    },
  });

  const jobQueue = new JobQueue(RUNTIME_DIR, store.db);
  const journalStore = new JournalStore(store.db);
  // Optional per-installation overrides. When unset (the default), LinearWriter
  // resolves the target state from each issue's own team — correct across teams,
  // which a single global UUID can never be. Only forward keys that are actually set.
  const linearStateIds = {
    ...(process.env.LINEAR_STATE_IN_PROGRESS ? { inProgress: process.env.LINEAR_STATE_IN_PROGRESS } : {}),
    ...(process.env.LINEAR_STATE_IN_REVIEW ? { inReview: process.env.LINEAR_STATE_IN_REVIEW } : {}),
    ...(process.env.LINEAR_STATE_DONE ? { done: process.env.LINEAR_STATE_DONE } : {}),
  };
  const linearWriter = new LinearWriter({ stateIds: linearStateIds });
  const preferencesStore = new PreferencesStore(store.db);
  const sessionShell = new SessionShell({
    cwdFor: (id) => manager.getCwd(id),
    broadcast: (id, message) => manager.broadcast(id, message),
    enabled: () => preferencesStore.getShellCommandsEnabled(),
  });
  // Token-aware launch queue. Constructed before the engine (which takes it as a dep).
  // `latestAccountUsage` is declared later and read lazily through the closure — same
  // pattern as tokenScheduler below.
  const launchGovernor = new LaunchGovernor({
    getSnapshot: () => latestAccountUsage ?? undefined,
    getConcurrency: () => preferencesStore.getLaunchConcurrency(),
    heldUnits: () => heldLaunchUnits(jobQueue.list()),
    isPaused: () => preferencesStore.getLaunchQueuePaused(),
    setPaused: (paused) => { preferencesStore.merge({ launchQueuePaused: paused }); },
    isUpdatePaused: () => preferencesStore.getUpdatePaused(),
    onChange: () => notifyLaunchStatesChanged(),
  });
  jobQueue.subscribe(() => launchGovernor.refresh());
  const decisionStore = new DecisionStore(store.db);
  const decisions = createDecisionIntake({ store: decisionStore });
  const engine = new WorkEngine({
    decisions,
    queue: jobQueue,
    linearWriter,
    sessionManager: manager,
    worktreeManager,
    jobsDir: join(RUNTIME_DIR, 'jobs'),
    runtimes,
    actionsStore,
    modes,
    interactive,
    journalStore,
    actionRegistry,
    governor: launchGovernor,
    writeActionMeta: (id, meta) => sessionStore.writeActionMeta(id, meta),
    writeSystemPrompt: (id, text) => sessionStore.writeSystemPrompt(id, text),
    preapprovalDefaults: () => preferencesStore.getPreapprovalDefaults(),
    planAutoApprove: () => preferencesStore.getPlanAutoApprove(),
    prReviewers: () => preferencesStore.getPrReviewers(),
    onDraftVerdict: (jobId, stepId, detail) => actionRunLedger.noteVerdict(jobId, stepId, detail),
    onSessionsRetired: (ids) => { for (const id of ids) queue.retireSession(id, 'Step session retired'); },
    contextTokensFor: (id) => {
      const cw = latestStatuslineBySession.get(id)?.contextWindow as { current_usage?: Record<string, number | undefined> } | undefined;
      const u = cw?.current_usage;
      return u && (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    },
    endTurn: (id) => {
      stopTracker.consume(id);
      endTurn(id);
    },
    hostCompacts: () => !hostClient || Number(hostClient.hostVersion) >= 4,
  });
  const runsStore = new RunsStore(store.db);
  const usageLedger = new UsageLedger(store.db);
  const actionRunsStore = new ActionRunsStore(store.db);
  const denialsStore = new DenialsStore(store.db);
  const groupRevisions = new PermissionGroupRevisionsStore(store.db);
  const runBlobs = new BlobStore(store.db);
  // Before anything can launch: a stashed snapshot's blob isn't referenced by a row yet.
  console.log(`[action-runs] pruned ${runBlobs.prune(actionRunsStore.referencedBlobs())} unreferenced snapshot blobs`);
  void (async () => {
    for (const [gitDir, shas] of actionRunsStore.snapshotsByRepo()) {
      if (!existsSync(gitDir)) {
        console.log(`[action-runs] ${actionRunsStore.forgetSnapshots(gitDir, shas)} run(s) lost their snapshot with ${gitDir}`);
        continue;
      }
      try {
        const { missing } = await reconcileSnapshotRefs(gitDir, shas);
        if (missing.length) console.log(`[action-runs] ${actionRunsStore.forgetSnapshots(gitDir, new Set(missing))} run(s) in ${gitDir} lost their snapshot to git gc`);
      } catch (e) {
        console.warn(`[action-runs] snapshot refs for ${gitDir}: ${(e as Error).message}`);
      }
    }
  })();
  const reloadActions = () => {
    try { ensureActionsInstalled(bundledRepoDir(SRC_DIR), RUNTIME_DIR, deliverActions, actionRevisionsStore); } catch { /* tolerate */ }
    try { actionRegistry.load(); } catch (e) { console.warn(`[action-revert] registry reload failed: ${(e as Error).message}`); }
  };
  const actionRunLedger = new ActionRunLedger({
    store: actionRunsStore,
    blobs: runBlobs,
    skillFor: readSkillMd,
    onSettled: (action) => {
      try { notifyAll({ type: 'action_run_settled', action }); } catch { /* during startup */ }
      try {
        autoRevertIfRegressed(action, {
          store: actionRevisionsStore,
          actionsStore,
          runsFor: (a) => actionRunsStore.listByAction(a),
          dirFor: (a) => actionDirFor(outpostActionsDir, a).dir,
          repoActionsDir: REPO_ACTIONS_DIR,
          onReverted: (a) => {
            reloadActions();
            try { notifyAll({ type: 'actions_changed' }); } catch { /* during startup */ }
            try { notifyAll({ type: 'action_revised', action: a }); } catch { /* during startup */ }
          },
        });
      } catch (e) {
        console.warn(`[improver] auto-revert check for ${action}: ${(e as Error).message}`);
      }
    },
  });
  // Taken before the engine call for a closing submit, after it for a draft (which opens its round).
  noteRoundOutput = (tool, a) => {
    const jobId = a.jobId as string;
    const stepId = a.stepId as string | undefined;
    const runId = actionRunLedger.openRunId(jobId, stepId);
    if (!runId) return;
    actionRunLedger.noteOutput(runId, { tool, args: a });
    if (tool !== 'submit_step_progress' || !stepId) return;
    const action = engine.actionForStep(jobId, stepId);
    const rec = worktreeManager.get(stepId);
    const wt = rec && !rec.archivedAt ? rec.worktreePath : undefined;
    if (!action || !CODE_ROUND_ACTIONS.has(action) || !wt) return;
    const sessionId = actionRunsStore.get(runId)?.sessionId;
    // A round can finish before its launch snapshot does; the diff is only meaningful against it.
    void ((sessionId && pendingSnapshots.get(sessionId)) || Promise.resolve())
      .then(() => {
        const base = actionRunsStore.get(runId)?.baseSha;
        return base ? diffSince(wt, base).then((diff) => actionRunLedger.noteOutput(runId, { tool: 'worktree-diff', args: { diff } })) : undefined;
      })
      .catch((e) => console.warn(`[action-runs] worktree diff for ${runId}: ${(e as Error).message}`));
  };
  const pendingSnapshots = new Map<string, Promise<void>>();
  captureRoundSnapshot = (sessionId, env) => {
    const path = env.OUTPOST_ENVELOPE;
    if (!path) return;
    let envelope: string;
    try { envelope = readFileSync(path, 'utf8'); } catch { return; }
    const wt = engine.worktreePathForSession(sessionId);
    const seq = actionRunLedger.beginLaunch(sessionId, { envelopeRef: runBlobs.put(envelope), ...(wt ? { worktreePath: wt } : {}) });
    if (!wt) return;
    const pending = snapshotWorktree(wt)
      .then(({ commit, gitDir }) => actionRunLedger.completeLaunch(sessionId, seq, { baseSha: commit, gitDir }))
      .catch((e) => console.warn(`[action-runs] worktree snapshot for ${sessionId.slice(0, 8)}: ${(e as Error).message}`))
      .finally(() => { if (pendingSnapshots.get(sessionId) === pending) pendingSnapshots.delete(sessionId); });
    pendingSnapshots.set(sessionId, pending);
  };
  const runsCapture = createRunsCapture({
    runsStore,
    usageLedger,
    onRunAppended: (run) => notifyAll({ type: 'run_appended', run }),
  });

  const schedulesStore = new SchedulesStore(store.db);
  const nativeHandlers = new NativeHandlerRegistry();
  const envelopeEnrichers = new EnvelopeEnricherRegistry();
  // Late-bound: the improver's ActionEdit is owned by registerActionsRoutes, which runs well
  // after the scheduler is constructed. Read through the closure at fire time — same pattern as
  // `latestAccountUsage` above.
  let beginImproverEdit: ActionsRoutesHandlers['beginImproverEdit'] | undefined;
  let listPendingEdits: ActionsRoutesHandlers['listPendingEdits'] | undefined;
  const scriptEnv = () => ({ OUTPOST_HOOK_PORT: String(HOOK_PORT), DAEMON_AUTH: secret });
  const scheduler = new Scheduler({
    store: schedulesStore,
    guardProviders: createGuardProviders(() => latestAccountUsage ?? undefined, projectRegistry, worktreeManager),
    spawn: createSpawnDeps({
      engine,
      sessionManager: manager,
      projectRegistry,
      worktreeManager,
      runtimeDir: RUNTIME_DIR,
      apiUrl: config.httpPort !== null ? `http://127.0.0.1:${config.httpPort}` : '',
      hookPort: HOOK_PORT,
      secret,
      enrichers: envelopeEnrichers,
      recentLessons: (skill) => journalStore.recent(skill),
      runtimeFor: (skill) => {
        const runtime = resolveRuntime(actionRegistry.getAction(skill), undefined);
        const refuse = runtimes.refusal(runtime, skill, actionRegistry.inheritedGroups(skill) ?? []);
        return refuse ? { refuse } : runtime;
      },
    }),
    inline: createInlineDeps(scriptEnv, nativeHandlers, projectRegistry, worktreeManager),
    routing: createRoutingDeps(() => process.env.OUTPOST_SLACK_WEBHOOK_URL || undefined, projectRegistry, worktreeManager),
    notify: notifyAll,
  });

  // Launches token-opportunistic schedules when 5h/7d usage leaves headroom. Driven by the usage
  // poller's snapshot stream (hooked in usagePoller.onSnapshot below) — `latestAccountUsage` is
  // read lazily through the closure, so its later declaration is fine.
  const tokenScheduler = new TokenScheduler({
    store: schedulesStore,
    getSnapshot: () => latestAccountUsage ?? undefined,
    fire: (id) => scheduler.fireTokenOpportunistic(id),
  });

  const prWatcher = new PrWatcher({
    queue: jobQueue, engine, unpushedWork: (stepId) => engine.readUnpushedWork(stepId),
    requireApproval: (jobId, stepId) => engine.preapprovalsFor(jobId, stepId).requireApproval,
  });
  prWatcher.startHotLoop();
  const prFilePatches = new PrFilePatches();
  const userPrsWatcher = new UserPrsWatcher({
    db: store.db,
    onChange: (snap) => {
      try { notifyAll({ type: 'user_prs_changed', snapshot: snap }); }
      catch { /* pre-startup */ }
    },
  });

  nativeHandlers.register('mcp-expiry', () => new McpExpiryWatcher({
    daemonMcpServers,
    notify: (payload) => { void pushSender.send(payload); },
  }).runOnce());
  nativeHandlers.register('pr-watcher', async () => {
    const result = await prWatcher.runOnce();
    engine.redeliverParked();
    return result;
  });
  nativeHandlers.register('user-prs-watcher', () => userPrsWatcher.runOnce());
  const reviewIntake = new ReviewIntake({
    settings: () => preferencesStore.getPrReviewIntake(),
    projects: () => sessionStore.listProjects().filter((p) => !p.internal).map((p) => p.cwd),
    homeDir: homedir(),
    createExternalJob: (input) => engine.createExternalJob(input),
    postPlan: (jobId, steps) => engine.onPlanReady(jobId, 'initial', steps),
    unapprovedReviews: () => jobQueue.list()
      .filter((j) => j.source === 'pr-review' && (j.state === 'planning' || j.state === 'plan_pending_review'))
      .flatMap((j) => (j.externalRef?.url ? [{ jobId: j.id, url: j.externalRef.url }] : [])),
    settle: (jobId, prState) => engine.markJobDone(jobId, { who: 'system', body: `PR ${prState} before the review started` }),
  });
  nativeHandlers.register('review-intake', () => reviewIntake.runOnce());

  const server = new Server({
    httpPort: config.httpPort,
    peerOrigins: config.peerOrigins,
    ...(tsEnv ? {
      https: {
        certPath: tsEnv.certPath,
        keyPath: tsEnv.keyPath,
        bindAddress: config.bindAddress ?? tsEnv.ipv4,
        httpsPort: config.httpsPort,
      },
    } : {}),
  });

  function cwdForSession(sessionId: string): string | undefined {
    // Worktree sessions return PARENT project's cwd so project-scoped allowlist rules match.
    const wtRec = worktreeManager.get(sessionId);
    if (wtRec && !wtRec.archivedAt) return wtRec.projectCwd;
    // In-memory spawn cwd handles brand-new sessions before the first JSONL flush.
    return sessionStore.findSession(sessionId)?.cwd ?? manager.getCwd(sessionId);
  }

  // Cache last statusline per session so the meter renders immediately on reattach after
  // the claude subprocess (and its event log) has exited. Memory-only by design.
  const latestStatuslineBySession = new Map<string, StatuslineUsage>();

  // action-edit/skill-edit sessions aren't user-facing "runs" — exclude them from the ledger.
  // Called from onSessionExit (ordinary completion/idle-reap/crash) and from the sessions
  // routes' explicit archive/delete handlers; runsCapture.onSessionEnd dedupes by sessionId
  // so a session torn down via the PWA doesn't get double-counted.
  function captureSessionEnd(id: string, schedule?: ScheduleRunContext): void {
    const kind = manager.getKind(id);
    if (kind === 'action-edit' || kind === 'skill-edit' || kind === 'schedule-edit') return;
    const found = sessionStore.findSession(id);
    if (!found) return;
    const sl = latestStatuslineBySession.get(id);
    runsCapture.onSessionEnd({
      sessionId: id,
      title: found.session.title,
      cwd: cwdForSession(id),
      durationMs: sl?.cost?.total_duration_ms,
      costUsd: sl?.cost?.total_cost_usd,
      schedule,
    });
  }

  // Forward-declared so the hook-server route can dispatch into the action-edit
  // handler defined later in main() (which closes over `actionEdits`, etc.).
  let onActionProposalHandler: (body: string) => Promise<void> = async () => { /* not yet wired */ };
  let recordActionDenial: (denial: {
    actionName: string;
    sessionId: string;
    toolName: string;
    toolInput: unknown;
  }) => void = () => { /* wired later */ };
  let onScheduleProposal: (p: { sessionId: string; name: string; summary: string; trigger: Trigger; what: What }) => void = () => { /* wired later */ };

  const permissionRequests = new PermissionRequests({
    store: new PermissionRequestsStore(store.db),
    timeoutMs: gateBudgetMs,
    resolver: denyingResolver((denial) => recordActionDenial(denial)),
    recordDenial: (req, ctx) => recordActionDenial({ actionName: ctx.action, sessionId: req.sessionId, toolName: req.rawName, toolInput: req.input }),
  });
  runtimeHost = createRuntimeHost({
    engine, manager, allowlist, queue, modes, actionRegistry, worktreeManager, interactive,
    recurrence, stopTracker, pushSender, runBlobs, actionRunLedger, runsCapture,
    latestStatuslineBySession,
    pullBashPatterns: () => permissionGroups.pull?.alwaysAllowBashPatterns ?? [],
    cwdForSession, findSessionTitle, notifyAll, endTurn, noteAuthFailure,
    // Reassigned once the action-edit handlers exist further down main().
    recordActionDenial: (denial) => recordActionDenial(denial),
    permissionRequests,
  });
  const { checkWorkLaunch, outpostDispatch } = createOutpostDispatch({
    engine, manager, jobQueue, journalStore, pushSender, decisions,
    noteRoundOutput: (tool, a) => noteRoundOutput(tool, a),
    renderMockup: (step, screen, opts) => renderStepMockup(step, screen, opts, { screenshotsDir: screenshotsDir(RUNTIME_DIR), repoDir: bundledRepoDir(SRC_DIR) }),
    renderTile: (a) => renderTile(a, { screenshotsDir: screenshotsDir(RUNTIME_DIR), repoDir: bundledRepoDir(SRC_DIR) }),
    onActionProposal: (body) => onActionProposalHandler(body),
    onScheduleProposal: (p) => onScheduleProposal(p),
  });
  hostClient?.bindMcp(new McpCalls({
    db: store.db, boot: hostClient.boot,
    owns: (id) => !!remote?.owns(id),
    dispatch: (id) => outpostDispatch({ hostSession: id }),
    send: (f) => hostClient.send(f),
    attached: () => hostClient.isAttached,
  }));

  // Loopback-only and authenticated by a per-launch secret — see hook-server.ts. Any new
  // endpoint added there must validate the secret header.
  const hookServer = new HookServer({
    port: HOOK_PORT,
    daemonAuthSecret: secret,
    evalSecret,
    onWorkPlanReady: async (body, credential) => {
      const payload = parseJsonObject(body) as { jobId: string; mode?: 'initial' | 'replan'; steps: unknown[]; drops?: string[]; feedback?: string; findings?: unknown } | null;
      if (!payload) throw new Error('invalid json body');
      checkWorkLaunch({ credential }, payload.jobId);
      engine.onPlanReady(payload.jobId, payload.mode ?? 'initial', payload.steps as never, payload.drops, payload.feedback, payload.findings as never);
    },
    onWorkStepResolved: async (body, credential) => {
      const payload = parseJsonObject(body) as { jobId: string; stepId: string; output?: string } | null;
      if (!payload) throw new Error('invalid json body');
      checkWorkLaunch({ credential }, payload.jobId, payload.stepId);
      engine.onStepResolved(payload.jobId, payload.stepId, { output: payload.output });
    },
    onWorkStepFailed: async (body, credential) => {
      const payload = parseJsonObject(body) as { jobId: string; stepId: string; reason: string } | null;
      if (!payload) throw new Error('invalid json body');
      checkWorkLaunch({ credential }, payload.jobId, payload.stepId);
      engine.onStepFailed(payload.jobId, payload.stepId, payload.reason);
    },
    onActionProposal: (body) => onActionProposalHandler(body),
    onWorkJournal: async (body) => {
      const payload = parseJsonObject(body) as { action?: string; jobId?: string; stepId?: string; outcome?: string; lesson?: string } | null;
      if (!payload) throw new Error('invalid json body');
      if (!payload.action || !payload.jobId || !payload.outcome || !payload.lesson) return;
      journalStore.append({
        action: payload.action,
        jobId: payload.jobId,
        stepId: payload.stepId,
        outcome: payload.outcome,
        lesson: payload.lesson,
      });
    },
    onEvalMcp: (path, body) => handleEvalMcp(path, body, { sessions: evalSessions, blob: (ref) => runBlobs.get(ref) }),
    ...(codex.available ? {
      onCodexPreTool: (body: string) => hostClient ? hostClient.hook('codex', secret, undefined, body) : codex.handlePreToolUse(body),
    } : {}),
    ...(cursor.available ? {
      onCursorHook: (body: string, session: string | undefined) => hostClient ? hostClient.hook('cursor', secret, session, body) : cursor.handleHook(body, session),
    } : {}),
    onMcp: (body, credential) => handleMcpRequest(body, OUTPOST_MCP_TOOLS, outpostDispatch({ credential })),
    onCreateJob: async (p: { source: string; title: string; body?: string; dedupeKey?: string; externalRef?: JobRecord['externalRef'] }) =>
      engine.createExternalJob(p),
  });

  // Static for daemon lifetime; new plugin/skill installs require a restart to surface.
  const slashCommands = discoverSlashCommands();
  console.log(`[daemon] discovered ${slashCommands.length} slash commands`);

  const seenStore = new SessionSeenStore(store.db);
  seenStore.retain(new Set(sessionStore.listProjects().flatMap((p) => p.sessions.map((s) => s.id))));
  registerSessionsRoutes(server, {
    sessionStore, manager, runtime, runtimes, worktreeManager, queue, recurrence, allowlist,
    switchRefusal: (id, target) => engine.sessionSwitchRefusal(id, target),
    resumeRefusal: (id, target) => engine.sessionRuntimeRefusal(id, target),
    wheelRefusal: (id) => engine.wheelRefusal(id),
    onRuntimeSwitched: (id, interrupted) => engine.onRuntimeSwitched(id, interrupted),
    latestStatuslineBySession, cwdForSession, summarizeToolInput, captureSessionEnd,
    interactive,
    seenStore,
    notify: (m) => notifyAll(m),
    interactiveTarget: (id) => engine.interactiveTarget(id),
    jobIdForSession: (id) => engine.jobIdForSession(id),
    markJobEngaged: (id) => engine.markEngaged(id),
    // engine.tick is async; the route doesn't wait on it — the WS broadcast is what tells
    // the client anything happened.
    tickJob: (id) => { void engine.tick(id); },
    info: {
      version: pkg.version,
      approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
      home: homedir(),
      slashCommands,
      vapidPublicKey: vapid.publicKey,
      origin: publicOrigin,
    },
  });
  registerFileRoutes(server, { sessionStore, runtimeDir: RUNTIME_DIR, worktreeRecordFor: (id) => engine.worktreeRecordForSession(id) ?? worktreeManager.get(id) });
  registerGitRoutes(server, { sessionStore, worktreeManager, engine, prWatcher, preferencesStore, jobQueue });
  registerProjectsRoutes(server, { sessionStore, projectRegistry });
  // A Reject or a stage nudge reaches a conversational author exactly as a typed message does
  const sendSessionTurn = async (id: string, text: string): Promise<void> => {
    if (!manager.isLive(id)) await manager.wake(id);
    manager.sendTurn(id, { text });
    const jobId = engine.jobIdForSession(id);
    if (jobId) engine.markEngaged(jobId);
    engine.onConversationalUserMessage(id);
  };
  const draftDeps = { jobQueue, store: decisionStore, engine, sendSessionTurn };
  const draftAdapters = createDraftAdapters(draftDeps);
  const decisionBroadcast = createDecisionBroadcaster({ store: decisionStore, adapters: draftAdapters, notify: notifyAll });
  decisionStore.onChange = decisionBroadcast.changed;
  const decisionsFor = decisionBroadcast.snapshot;
  const decisionsInFlight = new Set<string>();
  const decisionGuard = createDecisionGuard(draftDeps, draftAdapters, { enforce: ENFORCED_KINDS, inFlight: decisionsInFlight });
  const decisionApplier = createDecisionApplier({
    store: decisionStore, adapters: draftAdapters, sendSessionTurn, inFlight: decisionsInFlight, log: (l) => console.log(l),
  });
  // Only once sessions are adopted, since a mid-turn session reads as idle before that; the verdict route waits on the same flag
  let decisionSweeps: NodeJS.Timeout | undefined;
  const startDecisionSweeps = (): void => {
    if (decisionSweeps) return;
    void decisionApplier.sweep();
    decisionSweeps = setInterval(() => void decisionApplier.sweep(), 1000).unref();
  };
  registerJobsRoutes(server, { jobQueue, engine, prWatcher, prFilePatches, scheduler, sessionStore, worktreeManager, projectRegistry, jobsDir: join(RUNTIME_DIR, 'jobs'), interactive, runtimes, decisionGuard, decisionsFor,
    onPlanEdited: (jobId, before) => rebaseOpenPlan(decisionStore, jobQueue.get(jobId), before) });
  registerAuthorDraftRoutes(server, { jobQueue, engine, decisionGuard });
  registerDecisionRoutes(server, {
    store: decisionStore, adapters: draftAdapters, engine, jobs: jobQueue, inFlight: decisionsInFlight, ready: () => decisionSweeps !== undefined,
  });
  registerMockupRoutes(server, { jobQueue, screenshotsDir: screenshotsDir(RUNTIME_DIR), repoDir: bundledRepoDir(SRC_DIR) });
  registerPushRoutes(server, { pushStore, pushSender, userPrsWatcher });
  registerMetaRoutes(server, {
    actionRegistry, permissionGroups, allowlist,
    actionsStore, actionsStorePath: join(RUNTIME_DIR, 'actions.json'), projectRegistry, worktreeManager,
    journalStore, denialsStore, daemonMcpServers,
    permissionConfig, groupRevisions,
  });
  registerAuthRoutes(server, { loginFlows, claudeLogin, connectors: new McpConnectorList(store.db) });
  registerScreenshotRoutes(server, { screenshotsDir: screenshotsDir(RUNTIME_DIR) });
  const resolveLoginBin = (r: 'codex' | 'cursor') => (r === 'codex' ? resolveCodexBin() : resolveCursorBin());
  registerRuntimesRoutes(server, {
    runtimes, login: new RuntimeLoginFlows(resolveLoginBin), resolveBin: resolveLoginBin, acpAgentsPath, buildAcpRuntime,
    claudeModels: new ClaudeModelList(),
  });
  registerRunsRoutes(server, { runsStore, usageLedger, getAccountUsage: () => latestAccountUsage });
  registerSchedulesRoutes(server, { store: schedulesStore, scheduler, notify: notifyAll, tokenStatus: (id) => tokenScheduler.describe(id) });
  registerPreferencesRoutes(server, { preferencesStore, notify: notifyAll });

  // A second instance of the same stateless factory registerMetaRoutes uses — both close over
  // the same permissionGroups object and group store, so a `promote` verdict
  // applied here gets the identical validate/write/reload/revision guarantees as the group
  // editor itself, with no group-writing logic duplicated in routes/actions.ts.
  const applyGroup = createGroupApplier({
    actionRegistry, permissionGroups, permissionConfig, groupRevisions,
  });
  const evalStore = new EvalStore(store.db);
  const EVAL_SCRATCH_DIR = join(RUNTIME_DIR, 'eval-scratch');
  const evalQueue = new EvalQueue();
  const busyCount = () => manager.workingCount() + evalQueue.pending;
  const updater = new Updater({
    repoDir: join(SRC_DIR, '..'),
    supervised: SUPERVISED,
    getAuto: () => preferencesStore.getAutoUpdate(),
    setAuto: (v) => { preferencesStore.merge({ autoUpdate: v }); },
    busyCount,
    restart: () => shutdown('update'),
    onChange: (status) => { try { notifyAll({ type: 'update_status', status }); } catch { /* pre-startup */ } },
    attachedHostVersion: () => hostClient?.hostVersion,
    onHostBump: () => hostRestarter?.markBump(),
    hostPending: () => hostRestarter?.pending() ?? null,
    hostError: () => hostRestarter?.lastError ?? null,
  });
  // Adopted host sessions count in workingCount, so the hello's busy list (a one-off snapshot) isn't needed.
  const hostRestarter = hostClient && new HostRestarter({
    expected: HOST_VERSION,
    supervised: SUPERVISED,
    busyCount,
    hostBusy: () => 0,
    getPaused: () => preferencesStore.getUpdatePaused(),
    setPaused: (on) => { preferencesStore.merge({ updatePaused: on || undefined }); },
    getPlanned: () => preferencesStore.getHostRestartPlanned(),
    setPlanned: (v) => { preferencesStore.merge({ hostRestartPlanned: v }); },
    kickstart: () => kickstartHost(),
    onChange: () => { updater.notify(); launchGovernor.updatePauseChanged(); },
    log: (m) => console.log(`[update] ${m}`),
  });
  registerUpdateRoutes(server, { updater });
  const judge = claudeJudge();
  const replayDeps = {
    sessions: evalSessions,
    blob: (ref: string) => runBlobs.get(ref),
    actionDir: (a: string) => actionDirFor(outpostActionsDir, a).dir,
    hookPort: HOOK_PORT,
    secret: evalSecret,
    scratchRoot: EVAL_SCRATCH_DIR,
    preTool: {
      allows: (tool: string, input: unknown, action: string, worktree: string | undefined, sid: string) => allowlist.allows(tool, input, undefined, action, worktree, sid),
      gated: (name: string) => actionRegistry.gatedFor(name),
      pullPatterns: permissionGroups.pull?.alwaysAllowBashPatterns ?? [],
      blob: (ref: string) => runBlobs.get(ref),
    },
  };
  const evalDeps = {
    runs: (a: string) => actionRunsStore.listByAction(a),
    spent: (a: string) => spentRunIds(actionRevisionsStore.listByAction(a)),
    blob: (ref: string) => runBlobs.get(ref),
    replay: (run: ActionRunRecord, skillMd: string, evalId: string, budget: number, signal?: AbortSignal) => replayRun(run, skillMd, evalId, budget, replayDeps, signal),
    judge,
    store: evalStore,
    baselines: new BaselineCache(store.db),
    revisions: actionRevisionsStore,
  };
  const evalWaiters = new Map<string, Array<(r: { id: string; outcome: EvalOutcome; reasons: string[] }) => void>>();
  // One live eval per improver session: a redraft supersedes the proposal the previous eval was grading.
  const evalAborts = new Map<string, { evalId: string; ctl: AbortController }>();
  const evalHalt = new AbortController();
  // Idempotent per record: the boot sweep and a restored review card can both ask for the same eval.
  const queueEval = (rec: EvalRecord, onDone?: (r: { id: string; outcome: EvalOutcome; reasons: string[] }) => void) => {
    const waiting = evalWaiters.get(rec.id);
    if (waiting) { if (onDone) waiting.push(onDone); return; }
    evalWaiters.set(rec.id, onDone ? [onDone] : []);
    const prior = evalAborts.get(rec.editSessionId);
    if (prior && prior.evalId !== rec.id) prior.ctl.abort();
    const ctl = new AbortController();
    evalAborts.set(rec.editSessionId, { evalId: rec.id, ctl });
    evalQueue.enqueue(async () => {
      try {
        let done: EvalRecord;
        try {
          done = await runEval(rec, evalDeps, { supersede: ctl.signal, halt: evalHalt.signal });
        } catch (e) {
          // Settled rather than left pending: an auto-applying card waits on this verdict, hidden from the cockpit.
          const reasons = [`eval crashed: ${(e as Error).message}`];
          done = evalStore.save({ ...(evalStore.get(rec.id) ?? rec), outcome: 'inconclusive', reasons, endedAt: Date.now() });
        }
        if (!done.outcome) { console.log(`[eval] ${done.action}: halted, resumes on next start`); return; }
        console.log(`[eval] ${done.action}: ${done.outcome} ($${done.spentUsd.toFixed(2)}) — ${done.reasons.join('; ')}`);
        for (const fn of evalWaiters.get(rec.id) ?? []) fn({ id: done.id, outcome: done.outcome!, reasons: done.reasons });
      } finally {
        evalWaiters.delete(rec.id);
        if (evalAborts.get(rec.editSessionId)?.evalId === rec.id) evalAborts.delete(rec.editSessionId);
      }
    });
  };
  const actionRoutes = registerActionsRoutes(server, {
    outpostActionsDir, RUNTIME_DIR, SRC_DIR, secret, config,
    actionRegistry, actionsStore, allowlist, actionRunsStore, denialsStore, actionRunLedger,
    actionRevisionsStore, actionEditsStore: new ActionEditsStore(store.db), manager, engine, notifyAll,
    deliverActions,
    permissionGroups, applyGroup,
    evaluateProposal: (input, onDone) => {
      const rec = evalStore.forEdit(input.editSessionId, input.proposal.postedAt);
      if (rec?.outcome) { onDone({ id: rec.id, outcome: rec.outcome, reasons: rec.reasons }); return; }
      queueEval(rec ?? evalStore.save(newEvalRecord(input)), onDone);
    },
    noteProposalVerdict: (sid, postedAt, verdict) => { evalStore.noteUserVerdict(sid, postedAt, verdict); },
    improverAutoApply: () => preferencesStore.getImproverAutoApply(),
  });
  registerEvalsRoutes(server, { evalStore });
  recordActionDenial = actionRoutes.recordActionDenial;
  onActionProposalHandler = actionRoutes.onActionProposalHandler;
  beginImproverEdit = actionRoutes.beginImproverEdit;
  listPendingEdits = actionRoutes.listPendingEdits;

  // Assembles the evidence for one action per fire and points the session at it. Daemon-side
  // in TypeScript on purpose: reflection quality is the binding constraint, so the model gets
  // a curated pack rather than a query API to go fishing with.
  envelopeEnrichers.register('meta.improve-actions', (ctx) => {
    const packDeps = {
      listActionNames: () => actionRegistry.listActions().map((a) => a.name),
      runsFor: (action: string) => actionRunsStore.listByAction(action),
      denialsFor: (action: string) => denialsStore.list(action),
      revisionsFor: (action: string) => actionRevisionsStore.listByAction(action),
      lessonsFor: (action: string) => journalStore.recent(action),
      skillMdFor: readSkillMd,
      blob: (ref: string) => runBlobs.get(ref),
      pendingEdits: () => listPendingEdits?.() ?? [],
      now: () => Date.now(),
    };
    const opts = parsePackOpts(ctx.args);
    const picked = selectActionToImprove(packDeps, opts);
    if (!picked) throw new SkipRun('Skipped — no action has enough new run evidence to review');
    console.log(`[improver] selected ${picked.reason}`);
    return {
      envelope: {
        actionName: picked.action,
        whySelected: picked.reason,
        improve: buildImprovementPack(picked.action, packDeps, opts, picked.reason),
      },
      cwd: actionDirFor(outpostActionsDir, picked.action).dir,
      // The skill posts its proposal with this id; without it the proposal has no edit to land on.
      env: (sessionId) => ({ ACTION_EDIT_SESSION_ID: sessionId }),
      onSpawned: (sessionId) => {
        // 'action-edit' reuses onSessionExit's cleanup and keeps the improver out of the
        // user-facing runs ledger. Safe for a pending proposal now that dropEditForSession
        // preserves one (see onSessionGone).
        manager.tagKind(sessionId, 'action-edit');
        engine.bindAction(sessionId, 'meta.improve-actions');
        engine.stampActionSession(sessionId, 'meta.improve-actions', `Improve action: ${picked.action}`);
        beginImproverEdit?.({ sessionId, actionName: picked.action });
      },
    };
  });

  registerActionRevisionsRoutes(server, {
    outpostActionsDir, actionsStore, revisionsStore: actionRevisionsStore, notifyAll, reloadActions,
    evalFor: (id) => evalStore.get(id), repoActionsDir: REPO_ACTIONS_DIR,
  });

  // Same shape meta.orchestrate's envelope carries, reproduced here rather than exposed off
  // WorkEngine — the schedule builder only needs it as a read-only hint of what already exists.
  // Deliberately unscoped, unlike buildActionCatalog's two slices: a schedule can run an action
  // no job plan may emit (meta.improve-actions is exactly that), so `plannable` isn't its question.
  const scheduleRoutes = registerScheduleEditRoutes(server, {
    edits: new ScheduleEditsStore(store.db), manager, engine, notifyAll, config, secret, runtimeDir: RUNTIME_DIR,
    actionCatalog: () => actionRegistry.listActions().map((a) => ({
      name: a.name,
      description: a.frontmatter.description,
      category: a.frontmatter.outpost.category,
      runner: a.frontmatter.outpost.runner,
      side_effects: a.frontmatter.outpost.side_effects,
      input_schema: a.inputSchema,
      output_schema: a.outputSchema,
    })),
    runScriptTest: async (what) => {
      if (!homeOrKnownCwd(what.cwd, projectRegistry, worktreeManager)) {
        return { outcome: 'error', output: `cwd is not a registered project or your home directory: ${what.cwd}` };
      }
      const r = await runScript({ script: what.script, cwd: what.cwd, env: scriptEnv(), timeoutMs: scriptTimeoutMs(what.timeoutSec) });
      return { outcome: r.outcome, output: r.output };
    },
  });
  onScheduleProposal = (p) => scheduleRoutes.onProposal(p);




  // Held open by every client for the app lifetime; carries all approval events so
  // cross-session toasts fire even when no session WS is attached.
  const notificationClients = new Set<import('ws').WebSocket>();
  function notifyAll(message: unknown): void {
    const payload = JSON.stringify(message);
    for (const ws of notificationClients) ws.send(payload);
  }

  // Launch-queue state changed (a launch fired, parked, freed a slot, or was cancelled).
  // The PWA re-fetches per-job launch status on this. Wired as the governor's onChange.
  function notifyLaunchStatesChanged(): void {
    try { notifyAll({ type: 'work_launch_changed' }); } catch { /* pre-startup */ }
  }

  // A session's turn ending or its proc exiting usually changes no job state
  // (e.g. an implement session finishing leaves the step in `implementing`), so
  // the queue emits no broadcast and the PWA keeps showing the job as Running.
  // Re-broadcast the owning job with fresh liveness on those edges.
  const rebroadcastJobLiveness = (sessionId: string) => {
    const jobId = engine.jobIdForSession(sessionId);
    if (!jobId) return;
    const owner = jobQueue.get(jobId);
    if (!owner) return;
    try { notifyAll({ type: 'work_job_changed', jobId, job: serializeJob(owner, (id) => engine.isSessionWorking(id), (job) => engine.launchStatusFor(job), (id) => interactive.isInteractive(id), (id) => engine.hasProjectSteps(id)) }); }
    catch { /* notifyAll not in scope yet during startup */ }
  };

  // Coalesce bursts of session-spawn notifications into a single broadcast so a
  // work orchestrator kicking off multiple child sessions produces one refresh.
  let sessionsChangedTimer: NodeJS.Timeout | null = null;
  function scheduleSessionsChangedBroadcast(): void {
    if (sessionsChangedTimer) return;
    sessionsChangedTimer = setTimeout(() => {
      sessionsChangedTimer = null;
      notifyAll({ type: 'sessions_changed' });
    }, 200);
  }

  // Account-wide 5h/7d usage isn't in statusLine; UsagePoller hits claude.ai's OAuth
  // endpoint on a usage-adaptive cadence. Cache last snapshot for reconnect-replay.
  let latestAccountUsage: AccountUsageSnapshot | null = null;
  const usagePoller = new UsagePoller({
    onSnapshot: (snap) => {
      latestAccountUsage = snap;
      // breakdown is additive — the PWA tolerates its absence, so this stays cheap even
      // if the ledger has no entries yet.
      notifyAll({ type: 'daemon_account_usage', rateLimits: snap, breakdown: usageLedger.breakdown(5 * 60 * 60 * 1000, snap) });
      // Re-evaluate token-opportunistic schedules against the fresh headroom. Fire-and-forget;
      // the controller latches to serialize and never launches more than one job at a time.
      void tokenScheduler.onUsageSnapshot();
      // Fresh headroom may unblock parked autonomous launches — drain the launch queue too.
      launchGovernor.onUsageSnapshot();
    },
  });
  usagePoller.start();

  // Broadcast resolutions so cards render "Timed out" and multi-device sees the decision.
  queue.onResolve = (approval, decision) => {
    // Record before broadcasting so the next approval's onNotify sees the new count.
    recurrence.record({
      cwd: cwdForSession(approval.sessionId) ?? approval.sessionId,
      toolName: approval.toolName,
      toolInput: approval.toolInput,
      decision: decision.allow ? 'allow' : 'deny',
    });
    notifyAll({
      type: 'approval_resolved',
      approvalId: approval.id,
      sessionId: approval.sessionId,
      toolName: approval.toolName,
      agentId: approval.agentId,
      agentType: approval.agentType,
      decision: decision.allow ? 'allow' : 'deny',
      reason: decision.reason,
      timedOut: !decision.allow && (decision.reason ?? '').startsWith('Approval timed out'),
    });
  };

  // A restored card's call died with the old daemon, so its answer can only reach the session as a turn.
  queue.onRestoredDecision = (approval, decision) => {
    const text = restoredDecisionTurn(approval, decision);
    if (!text) return;
    void manager.wake(approval.sessionId)
      .then(() => manager.sendTurn(approval.sessionId, { text }))
      .catch((e: Error) => console.log(`[approvals] resume after restored decision failed for ${approval.sessionId.slice(0, 8)}: ${e.message}`));
  };

  server.onWebSocket((ws, req) => {
    const url = req.url ?? '';

    if (url === '/ws/notifications') {
      notificationClients.add(ws);
      // Snapshot pending queue so reconnects populate state without firing stale toasts.
      const titleById = new Map<string, string>();
      for (const p of sessionStore.listProjects()) for (const s of p.sessions) titleById.set(s.id, s.title);
      if (latestAccountUsage) {
        ws.send(JSON.stringify({
          type: 'daemon_account_usage',
          rateLimits: latestAccountUsage,
          breakdown: usageLedger.breakdown(5 * 60 * 60 * 1000, latestAccountUsage),
        }));
      }
      ws.send(JSON.stringify({
        type: 'notifications_snapshot',
        approvals: queue.listPending().map((a) => {
          const cwd = cwdForSession(a.sessionId);
          const suggestion = cwd ? recurrence.suggestionFor(cwd, a.toolName, a.toolInput) : null;
          return {
            approvalId: a.id,
            sessionId: a.sessionId,
            tool: a.tool,
            toolName: a.toolName,
            toolInput: a.toolInput,
            toolUseId: a.toolUseId,
            agentId: a.agentId,
            agentType: a.agentType,
            enqueuedAt: a.enqueuedAt,
            expiresAt: queue.deadline(a),
            restored: a.restored,
            summary: summarizeToolInput(a.toolName, a.toolInput),
            sessionTitle: titleById.get(a.sessionId),
            suggestion,
          };
        }),
      }));
      // Accept approval_decide here too: notifications WS survives iOS backgrounding,
      // session WS often doesn't. Without this, decisions sent while session WS is
      // closed are dropped and the hook eventually times out.
      ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => handleNotificationsMessage(raw, { queue }));
      ws.on('close', () => notificationClients.delete(ws));
      return;
    }

    const m = url.match(/^\/ws\/sessions\/([\w-]+)(?:\?.*)?$/);
    if (!m) {
      ws.close();
      return;
    }
    const sessionId = m[1]!;
    // Query: cwd (first attach only), spawn=worktree|shared, base=<branch>,
    // model=<alias or model id> (first attach only; absent = claude default),
    // since=<seq> for replay-on-reconnect. SessionManager validates and may emit replay_gap.
    let cwd: string | undefined;
    let spawnMode: 'shared' | 'worktree' | undefined;
    let baseBranch: string | undefined;
    let model: string | undefined;
    let since: number | undefined;
    // mode=<approval mode> carries the client's default for a brand-new session
    // so it takes effect server-side at spawn, rather than the PWA healing it
    // after the first broadcast (which the ⌘K spawn path never armed).
    let spawnApprovalMode: string | undefined;
    let runtimeHint: string | undefined;
    let epoch: string | undefined;
    const queryIdx = url.indexOf('?');
    if (queryIdx >= 0) {
      const params = new URLSearchParams(url.slice(queryIdx + 1));
      const rawCwd = params.get('cwd');
      if (rawCwd) cwd = rawCwd;
      const rawSpawn = params.get('spawn');
      if (rawSpawn === 'worktree' || rawSpawn === 'shared') spawnMode = rawSpawn;
      const rawBase = params.get('base');
      if (rawBase) baseBranch = rawBase;
      const rawModel = params.get('model');
      if (rawModel && isModelId(rawModel)) model = rawModel;
      const rawMode = params.get('mode');
      runtimeHint = params.get('runtime') ?? undefined;
      epoch = params.get('epoch') ?? undefined;
      if (rawMode) spawnApprovalMode = rawMode;
      const rawSince = params.get('since');
      if (rawSince !== null) {
        const n = Number(rawSince);
        // undefined → SessionManager defaults to 0 (send everything in the log).
        if (Number.isFinite(n) && n >= 0) since = Math.floor(n);
      }
    }
    manager.attach(sessionId, ws, { cwd, spawnMode, baseBranch, since, epoch, model, runtime: runtimeHint });
    // Seed the spawn default only when this session has never had a mode set —
    // a reconnect (or a session whose mode the user already changed) keeps its
    // stored choice. modes.set() validates and ignores anything unrecognized.
    if (spawnApprovalMode && !modes.has(sessionId)) {
      try { modes.set(sessionId, spawnApprovalMode as ApprovalMode); }
      catch { /* invalid mode in query — fall back to the 'ask' default */ }
    }
    ws.send(JSON.stringify({ type: 'approval_mode', sessionId, mode: modes.get(sessionId) }));
    // Replay last statusline so the meter renders before claude's next fire; PWA handler is idempotent.
    const cachedSl = latestStatuslineBySession.get(sessionId);
    if (cachedSl) ws.send(JSON.stringify({ type: 'usage.updated', usage: { statusline: cachedSl } }));
    // Backstop: nothing thrown while dispatching a client frame may unwind through
    // ws.on('message'), where an uncaught error takes the whole daemon down and with
    // it every other session. handleSessionMessage guards its own known throwers;
    // this catches whatever a future branch forgets.
    ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      try {
        handleSessionMessage(raw, sessionId, {
          queue, manager, modes, shell: sessionShell, log: (l) => console.log(l),
          uploadsRoot: uploadsRootFor(RUNTIME_DIR),
          reply: (m) => ws.send(JSON.stringify(m)),
          onUserMessage: (id) => {
            const jobId = engine.jobIdForSession(id);
            if (jobId) engine.markEngaged(jobId);
            engine.onConversationalUserMessage(id);
          },
        });
      } catch (e) {
        console.error(`[api] session ${sessionId.slice(0, 8)} message handler threw: ${(e as Error).message}`);
        try { ws.send(JSON.stringify({ type: 'daemon_error', message: (e as Error).message })); } catch { /* socket already gone */ }
      }
    });
  });

  servePwa(server, PWA_DIR);

  await server.listen();
  await hookServer.listen();
  const swept = await sweepEvalScratch(EVAL_SCRATCH_DIR);
  if (swept) console.log(`[eval] cleared ${swept} replay(s) left over from a previous run`);
  // Oldest first, so a later proposal from the same improver session supersedes an earlier one.
  for (const rec of evalStore.pending().sort((a, b) => a.postedAt - b.postedAt)) queueEval(rec);
  evalQueue.start();

  // A restart signals only this process — tsx watch on a file change, launchctl kickstart, a
  // bootout. Unhandled, every Claude child outlived it mid-turn, still holding this run's
  // per-launch secret, and the next run 401'd its hooks (whose PreToolUse misses are not
  // blocking — see hook-server.ts) until the turn ended. Without the session host, closing them
  // first keeps "the sessions die with the daemon", which reconcileInterruptedSteps relies on to
  // resume them; under it, sessions outlive the daemon and the next attach adopts them.
  // The timer is the backstop if a close hangs; SIGKILL on the daemon still skips all of this,
  // which is why the pretool route fails closed on its own.
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals | 'update'): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(0), 8000).unref();
    clearInterval(decisionSweeps);
    updater.stop();
    hostRestarter?.stop();
    evalHalt.abort();
    killOneShots();
    scheduler.stop();
    prWatcher.stopHotLoop();
    usagePoller.stop();
    killScripts();
    void (SESSION_HOST ? Promise.resolve(0) : manager.closeAll('shutdown')).then(async (n) => {
      hostClient?.close();
      await store.backend.close().catch((err: Error) => console.warn(`[store] close failed: ${err.message}`));
      console.log(`[daemon] ${signal} — closed ${n} session(s), exiting`);
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  updater.start();
  if (config.httpPort !== null) {
    console.log(`[daemon] listening on http://127.0.0.1:${config.httpPort}`);
  }
  if (tsEnv) {
    console.log(`[daemon] listening on ${httpsUrl} (${config.bindAddress ?? tsEnv.ipv4})`);
  }
  if (config.peerOrigins.length) console.log(`[daemon] peer origins: ${config.peerOrigins.join(', ')}`);
  console.log(`[daemon] hook server on http://127.0.0.1:${HOOK_PORT} (loopback only)`);

  // Must precede anything that can mutate a job (the scheduler's first fire,
  // reconcileInterruptedSteps below) or those rounds settle before the ledger is
  // watching and their runs stay dangling.
  actionRunLedger.attach(jobQueue);
  actionRunLedger.reconcileAtBoot(jobQueue.list());

  seedBuiltinSchedules(schedulesStore, homedir());
  scheduler.start();

  // Broadcast every queue mutation to the notifications WS so the PWA work UI can
  // re-render the affected ticket without polling, and feed the runs ledger /
  // schedule-run completion. This must stay unconditional: schedule-spawned
  // code.* jobs go through engine.createJob directly and run regardless
  // of whether Linear integration is configured.
  jobQueue.subscribe((ev) => {
    if (ev.kind === 'upsert') {
      notifyAll({ type: 'work_job_changed', jobId: ev.jobId, job: serializeJob(ev.job, (id) => engine.isSessionWorking(id), (job) => engine.launchStatusFor(job), (id) => interactive.isInteractive(id), (id) => engine.hasProjectSteps(id)) });
      decisionBroadcast.changed(ev.jobId);
      const terminal = ev.job.state === 'done' || ev.job.state === 'failed' || ev.job.state === 'abandoned';
      // A schedule-spawned code.* job (createSpawnDeps.createJob) is a JobRecord like any
      // other — tag it with schedule context so it lands in the ledger as kind:'sched'
      // instead of a plain 'track' row.
      const scheduleRun = terminal ? schedulesStore.findRunByRef({ jobId: ev.job.id }) : undefined;
      const schedule = scheduleRun ? schedulesStore.get(scheduleRun.scheduleId) : undefined;
      runsCapture.onJobEvent(ev.job, schedule ? { id: schedule.id, name: schedule.name, skill: whatLabel(schedule.what) } : undefined);
      if (terminal) {
        void scheduler.completeRunByRef({ jobId: ev.job.id }, {
          outcome: ev.job.state === 'done' ? 'ok' : 'error',
          verdict: { summary: ev.job.state === 'done' ? 'Done' : (ev.job.failure?.reason ?? 'Failed') },
        });
      }
    } else {
      notifyAll({ type: 'work_job_changed', jobId: ev.jobId, job: null });
      decisionBroadcast.forget(ev.jobId);
    }
  });

  // Rehydrate in-memory session→role/action bindings from the persisted queue before
  // anything can resume a session. Unconditional: reopen-orchestrator and step-resume run
  // through HTTP routes that are registered regardless of Linear integration.
  engine.rehydrateSessionBindings();

  // Only the boot's first attach adopts: later, a host session this daemon isn't running is one it closed while detached
  let hostAdopted = false;
  let idleAtHello: string[] | undefined;
  function onHostHello(ids: string[], busy: string[] | undefined): void {
    let adoptionRan = false;
    try {
      const owned = engine.ownedSessionIds();
      const first = !hostAdopted;
      hostAdopted = true;
      const queuedTurns = remote!.queuedTurns();
      if (first) {
        const mid = new Set([...(busy ?? runningSessions()), ...queuedTurns]);
        for (const id of ids) {
          const own = owned.get(id);
          // A user session with no transcript yet isn't archived, just new
          if (!owned.has(id) && sessionStore.findSession(id)?.session.archived) continue;
          const wt = own?.key ? worktreeManager.get(own.key) : undefined;
          // Stands in until a transcript names the real cwd: a worktree-less owned session spawned here
          const cwd = wt && !wt.archivedAt ? wt.worktreePath : own?.cwd ?? process.cwd();
          try {
            remote!.adopt(id, () => manager.adopt(id, mid.has(id), cwd));
          } catch (e) {
            console.warn(`[host-client] could not adopt ${id.slice(0, 8)}: ${(e as Error).message}`);
          }
        }
      }
      adoptionRan = true;
      const live = new Set([...ids.filter((id) => manager.isActive(id)), ...remote!.queuedSpawns()]);
      for (const id of owned.keys()) if (!live.has(id)) queue.retireSession(id, 'Approval timed out — permission expired');
      // A turn that ended while detached is in the replay; idle is only decided once the replay is delivered
      idleAtHello = first && busy ? ids.filter((id) => live.has(id) && !busy.includes(id) && !queuedTurns.has(id)) : undefined;
      const restart = hostRestarter?.onHello(hostClient!.hostVersion);
      engine.reconcileHostSessions(live);
      if (restart?.kind === 'restarted') {
        hostRestarter!.finishRestart();
        console.log(`[update] session host restarted for the update; resumed ${engine.resumeLostSince(restart.since)} job(s)`);
      }
      void engine.tick();
    } catch (e) {
      console.error(`[host-client] reconciling the session host's sessions failed: ${(e as Error).message}`);
    } finally {
      // Not on a hello that threw before adopting: sessions still mid-turn would read as idle
      if (adoptionRan) startDecisionSweeps();
    }
  }
  function onHostReplayDone(active: ReadonlySet<string>): void {
    const idle = idleAtHello;
    idleAtHello = undefined;
    if (!idle) return;
    try {
      engine.stallIdleSessions(new Set(idle.filter((id) => !active.has(id))));
      void engine.tick();
    } catch (e) {
      console.error(`[host-client] parking the session host's idle sessions failed: ${(e as Error).message}`);
    }
  }
  function runningSessions(): string[] {
    const ids: string[] = [];
    for (const j of jobQueue.list()) {
      for (const s of j.steps) {
        if (s.state === 'running' && s.sessionId) ids.push(s.sessionId);
        if (s.type === 'orchestrated') for (const d of s.dispatches) if (d.status === 'running' && d.sessionId) ids.push(d.sessionId);
      }
    }
    return ids;
  }

  console.log(`[work] actions available: ${loadedActionCount}`);
  // Under the session host, survivors are only known at attach (onHostHello); a store that never attached ran in-process last boot
  const hostOwnsSessions = SESSION_HOST && !!store.db.get('SELECT 1 FROM host_event_cursors LIMIT 1');
  if (hostOwnsSessions) engine.reconcileBootState();
  else engine.reconcileInterruptedSteps();
  engine.reconcileStartDelays();
  engine.reconcilePendingLaunches(hostOwnsSessions);
  void engine.tick();
  if (!hostClient) startDecisionSweeps();
  // Last, so the attach's adoption and reconcile see a fully loaded engine and the run ledger watching
  hostClient?.start();
  const queued = jobQueue.list().length;
  console.log(`[work] orchestrator started (queue: ${queued} job${queued === 1 ? '' : 's'})`);
  if (!process.env.LINEAR_API_TOKEN) {
    console.log('[work] LINEAR_API_TOKEN missing from ~/.outpost/.env — Linear intake disabled');
  }

  // Reclaim worktrees whose owner is gone: a job that finished before organic completion
  // reaped its own, or an interactive session the user never explicitly archived (the
  // 15-minute idle reap kills the process and leaves the checkout). Unconditional — worktrees
  // leak with or without Linear — and last, so the reconciles above have already settled any
  // step this would otherwise judge ownerless. A `failed` job counts as owned: it's a
  // resumable halt whose retry resumes into the checkout.
  void worktreeManager.sweepOrphaned((key) => {
    for (const job of jobQueue.list()) {
      const owns = job.steps.some((s) => s.id === key
        || (s.type === 'orchestrated' && s.dispatches.some((d) => d.id === key)));
      if (owns) return job.state !== 'done' && job.state !== 'abandoned';
    }
    return !!sessionStore.findSession(key);
  }).then((reaped) => {
    if (reaped.length) console.log(`[daemon] swept ${reaped.length} orphaned worktree(s)`);
  }).catch((e) => console.error(`[daemon] worktree sweep: ${(e as Error).message}`));
}

type SlashCommand = { name: string; source: string; description?: string };

// Scan order builtin → user → plugin → skill; first occurrence of a /name wins,
// so a user override beats a plugin shipping the same name.
function discoverSlashCommands(): SlashCommand[] {
  const out: SlashCommand[] = [];
  const seen = new Set<string>();
  const push = (c: SlashCommand) => {
    if (seen.has(c.name)) return;
    seen.add(c.name);
    out.push(c);
  };
  // claude --help doesn't enumerate slash commands; maintain manually.
  for (const b of ['clear', 'compact', 'context', 'usage', 'help', 'exit', 'mcp', 'config', 'login', 'logout', 'model']) {
    push({ name: `/${b}`, source: 'builtin' });
  }
  const claudeDir = join(homedir(), '.claude');
  // 1. User commands.
  scanCommandDir(join(claudeDir, 'commands'), 'user', push);
  // 2. Plugin commands AND plugin skills — a plugin ships either or both.
  scanPlugins(claudeDir, push);
  // 3. User skills at ~/.claude/skills/<name>/SKILL.md.
  scanSkillDir(join(claudeDir, 'skills'), 'skill', push);
  return out;
}

function scanCommandDir(dir: string, source: string, push: (c: SlashCommand) => void) {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const f of entries) {
    if (!f.endsWith('.md')) continue;
    const name = f.slice(0, -3);
    const description = readFrontmatterDescription(join(dir, f));
    push({ name: `/${name}`, source, ...(description ? { description } : {}) });
  }
}

// Driven off installed_plugins.json rather than a walk of plugins/cache: the cache
// keeps superseded version dirs and plugins the user has since disabled, neither of
// which Claude Code itself offers in the menu.
function scanPlugins(claudeDir: string, push: (c: SlashCommand) => void) {
  let manifest: { plugins?: Record<string, { installPath?: string }[]> };
  try {
    manifest = JSON.parse(readFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf-8'));
  } catch { return; }
  // Project-scoped enables aren't consulted — one daemon serves every cwd.
  let enabled: Record<string, boolean> = {};
  try {
    const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf-8'));
    if (settings?.enabledPlugins && typeof settings.enabledPlugins === 'object') enabled = settings.enabledPlugins;
  } catch { /* absent settings means nothing is explicitly disabled */ }
  for (const [key, installs] of Object.entries(manifest.plugins ?? {})) {
    if (enabled[key] === false) continue;
    const source = `plugin:${key.split('@')[0] ?? key}`;
    for (const install of installs ?? []) {
      if (!install?.installPath) continue;
      scanCommandDir(join(install.installPath, 'commands'), source, push);
      scanSkillDir(join(install.installPath, 'skills'), source, push);
    }
  }
}

function scanSkillDir(root: string, source: string, push: (c: SlashCommand) => void) {
  let entries: { name: string; isDirectory(): boolean }[];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const skillFile = join(root, e.name, 'SKILL.md');
    try { statSync(skillFile); } catch { continue; }
    const description = readFrontmatterDescription(skillFile);
    push({ name: `/${e.name}`, source, ...(description ? { description } : {}) });
  }
}

// Single-line `description:` from YAML frontmatter; multiline form not supported.
function readFrontmatterDescription(path: string): string | undefined {
  let content: string;
  try { content = readFileSync(path, 'utf-8'); } catch { return undefined; }
  // Cap at 4KB — skill bodies can be huge, frontmatter never is.
  const head = content.slice(0, 4096);
  const fm = head.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!fm || !fm[1]) return undefined;
  const m = fm[1].match(/^description:\s*(.+?)\s*$/m);
  return m && m[1] ? m[1] : undefined;
}

// Only run the daemon when this module is the entry point, not when imported by tests.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
