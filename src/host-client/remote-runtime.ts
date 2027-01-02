import { randomUUID } from 'node:crypto';
import {
  FrameTooLarge, SET_MODEL_PROTOCOL, type BootValues, type EventFrame, type GateCloseReason, type GateFrame, type LiveFrame, type OutEntry, type ServerFrame, type SpawnFrame,
} from '../host/protocol.js';
import type { ApprovalQueue } from '../permissions/approvals.js';
import { AcpRuntime } from '../runtime/acp/runtime.js';
import { expandActionTurn } from '../runtime/action-turn.js';
import { baseSessionEnv } from '../runtime/session-env.js';
import type {
  AgentRuntime, FirstTurnSeed, GateDecision, GateRequest, RuntimeHost, RuntimeId, RuntimeSession, StartCallbacks, StartOpts, TurnInput,
} from '../runtime/types.js';
import type { HostClient, HostHandler } from './client.js';

// A spawn queued while detached (a boot before its first attach, a host restarting) waits this long for one
const SPAWN_ATTACH_MS = 15_000;

export interface RemoteDeps {
  client: HostClient;
  host: () => RuntimeHost;
  actionBody: (name: string) => string | undefined;
  // The stored native id a non-Claude runtime resumes from; the host has no session store
  nativeId: (sessionId: string) => string | null;
  boot: BootValues;
  logDir: string;
  // Lazy: the daemon builds the queue after this
  queue?: () => ApprovalQueue;
  // Each attach's live sessions, before any replay: what the daemon adopts must be owned when its entries arrive
  onHello?: (ids: string[], busy: string[] | undefined) => void;
  // After the replay is delivered, with the sessions that moved since hello: a turn ended or failed in the replay, or one was sent while detached
  onReplayDone?: (active: ReadonlySet<string>) => void;
}

const RETIRED: Record<Exclude<GateCloseReason, 'stopped'>, string> = {
  expired: 'Approval timed out — permission expired',
  interrupted: 'Not run: interrupted',
};
// The card closes this far ahead of the host's deadline, so an Approve never lands on a gate the host already denied
export const CARD_LEAD_MS = 1_000;
// A replay can still carry a decided gate until the host's deadline; past it the entry can go
const DECIDED_GRACE_MS = 5_000;

// Kept from the gate's first frame until the host closes it, it leaves a replay, or its deadline passes, so a replay resends the decision rather than deciding again
interface DaemonGate { frame: GateFrame; decision?: GateDecision; timer: NodeJS.Timeout }

// Runs every session in the session host; each callback and gate it sends back is answered here, by the daemon
export class RemoteRuntimes implements HostHandler {
  private readonly sessions = new Map<string, RemoteSession>();
  // A runtime's own id after /clear → its session
  private readonly aliases = new Map<string, RemoteSession>();
  private readonly wrapped = new WeakMap<AgentRuntime, RemoteRuntime>();
  private queue: ServerFrame[] = [];
  private hostSessions = new Set<string>();
  private readonly dropped = new Set<string>();
  private readonly gates = new Map<string, DaemonGate>();
  private replayedGates: GateFrame[] = [];
  private adopting?: string;
  private attachedOnce = false;
  private activeSinceHello = new Set<string>();

  constructor(private readonly d: RemoteDeps) {
    d.client.bind(this);
  }

  wrap = (rt: AgentRuntime): AgentRuntime => {
    let w = this.wrapped.get(rt);
    if (!w) {
      w = new RemoteRuntime(rt, this);
      this.wrapped.set(rt, w);
    }
    return w;
  };

  host(): RuntimeHost {
    return this.d.host();
  }

  actionBody(name: string): string | undefined {
    return this.d.actionBody(name);
  }

  get attached(): boolean {
    return this.d.client.isAttached;
  }

  // A frame sent while detached is queued for whichever host attaches next, so a protocol-gated
  // frame needs a host that is attached now and known to speak it.
  speaks(protocol: number): boolean {
    return this.attached && (this.d.client.hostProtocol ?? 0) >= protocol;
  }

  // Throws FrameTooLarge rather than queuing a frame that can never be sent
  send(f: ServerFrame): void {
    if (this.d.client.send(f)) return;
    this.queue.push(f);
    this.d.client.kick();
  }

  // `run` must start the session synchronously; that start takes over the host's live session instead of spawning one
  adopt(id: string, run: () => void): void {
    this.adopting = id;
    try { run(); } finally { this.adopting = undefined; }
  }

  start(local: AgentRuntime, opts: StartOpts, cb: StartCallbacks): RemoteSession {
    const id = opts.sessionId;
    if (this.adopting === id && this.hostSessions.has(id)) {
      const s = new RemoteSession(id, local.id, this, opts, cb, local.id !== 'claude', opts.nativeId ?? opts.transcriptId);
      s.adopted(this.d.client.lastSeq(id));
      this.sessions.set(id, s);
      return s;
    }
    const nativeId = opts.nativeId ?? (opts.mode === 'resume' && local.id !== 'claude' ? this.d.nativeId(id) ?? undefined : undefined);
    const spawn: SpawnFrame = {
      t: 'spawn',
      session_id: id,
      runtime: local.id as RuntimeId,
      start: {
        ...(opts.transcriptId ? { transcript_id: opts.transcriptId } : {}),
        ...(nativeId ? { native_id: nativeId } : {}),
        ...(opts.redactSeeds?.length ? { redact_seeds: [...opts.redactSeeds] } : {}),
        ...(opts.launchCredential ? { launch_credential: opts.launchCredential } : {}),
        mode: opts.mode,
        cwd: opts.cwd,
        // The host lacks the OUTPOST_API_URL/PATH the daemon exports and any .env change since it started; only the inherited copy is filtered, never opts.env
        env: { ...baseSessionEnv(process.env), ...opts.env },
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.appendSystemPrompt ? { append_system_prompt: opts.appendSystemPrompt } : {}),
        ...(opts.permissionMode ? { permission_mode: opts.permissionMode } : {}),
        is_action: opts.isAction,
      },
      boot: this.d.boot,
      log_dir: this.d.logDir,
      ...(local instanceof AcpRuntime ? { acp_agent: local.opts.agent } : {}),
    };
    const s = new RemoteSession(id, local.id, this, opts, cb, local.id !== 'claude', nativeId ?? opts.transcriptId);
    if (!this.sendSpawn(spawn, s)) {
      this.queue.push(spawn);
      this.d.client.kick();
      s.timer = setTimeout(() => s.fail('Outpost session host is not attached'), SPAWN_ATTACH_MS);
      s.timer.unref();
    }
    this.sessions.set(id, s);
    return s;
  }

  // first_seq is read at send time, after any replay of the id's last incarnation has been committed
  private sendSpawn(spawn: SpawnFrame, s: RemoteSession): boolean {
    const firstSeq = this.d.client.lastSeq(spawn.session_id) + 1;
    if (!this.d.client.send({ ...spawn, first_seq: firstSeq })) return false;
    s.sent(firstSeq);
    return true;
  }

  dropQueued(id: string): void {
    this.queue = this.queue.filter((f) => !('session_id' in f) || f.session_id !== id);
  }

  alias(s: RemoteSession, id: string): void {
    this.aliases.set(id, s);
  }

  forget(s: RemoteSession): void {
    this.dropQueued(s.id);
    if (this.sessions.get(s.id) === s) this.sessions.delete(s.id);
    for (const [id, owner] of this.aliases) if (owner === s) this.aliases.delete(id);
  }

  onHello(ids: string[], busy: string[] | undefined): void {
    this.hostSessions = new Set(ids);
    this.activeSinceHello = new Set();
    // Before the first attach, sending a spawn for an id the host still runs would retire the live incarnation
    for (const s of this.sessions.values()) {
      if (this.attachedOnce || s.spawnSent || !this.hostSessions.has(s.id)) continue;
      this.queue = this.queue.filter((f) => f.t !== 'spawn' || f.session_id !== s.id);
      s.adopted(this.d.client.lastSeq(s.id));
    }
    this.d.onHello?.(ids, busy);
  }

  onReplayDone(): void {
    this.attachedOnce = true;
    // A host session nothing adopted at hello has no owner
    for (const id of this.hostSessions) if (!this.sessions.has(id)) this.d.client.send({ t: 'stop', session_id: id });
    for (const s of [...this.sessions.values()]) if (s.spawnSent && !this.hostSessions.has(s.id)) s.lost();
    for (const s of this.sessions.values()) if (s.holdUnknown) s.syncHeld();
    const q = this.queue;
    this.queue = [];
    for (const f of q) {
      if (f.t === 'turn') this.activeSinceHello.add(f.session_id);
      if (f.t !== 'spawn') {
        this.send(f);
        continue;
      }
      const s = this.sessions.get(f.session_id);
      if (s && !this.sendSpawn(f, s)) this.queue.push(f);
    }
    const replayed = this.replayedGates;
    this.replayedGates = [];
    const open = new Set(replayed.map((f) => f.gate_id));
    // A decision for a gate the host no longer has
    for (const [id, g] of this.gates) if (g.decision && !open.has(id)) this.dropGate(id);
    // A gate of a session stopped above goes unanswered: the stop closes it
    for (const f of replayed) if (this.owns(f.req.sessionId)) void this.gate(f);
    this.d.onReplayDone?.(this.activeSinceHello);
  }

  // Started while detached: absent from hello, but spawned once the replay is done
  queuedSpawns(): string[] {
    return [...this.sessions.values()].filter((s) => !s.spawnSent).map((s) => s.id);
  }

  // A turn sent while detached: the host doesn't count it as busy until the replay flushes it
  queuedTurns(): Set<string> {
    return new Set(this.queue.flatMap((f) => f.t === 'turn' ? [f.session_id] : []));
  }

  owns(sessionId: string): boolean {
    return this.sessions.has(sessionId) || this.aliases.has(sessionId);
  }

  onDetach(): void {
    // A replay cut short is sent again in full on the next attach
    this.replayedGates = [];
    for (const s of [...this.sessions.values()]) s.detached();
  }

  onGateClosed(gateId: string, reason: GateCloseReason | 'not_open'): void {
    const g = this.gates.get(gateId);
    this.dropGate(gateId);
    if (reason === 'not_open') return void console.warn(`[host-client] gate ${gateId.slice(0, 8)} was no longer open in the host`);
    // A stopped session's card stays: a step session's is retired with the step, an interactive one's lapses on the queue timer, and across a restart a restored card keeps its grant
    if (!g || reason === 'stopped') return;
    this.retireCard(g.frame.req, RETIRED[reason]);
  }

  onEntry(f: EventFrame): void {
    const s = this.sessions.get(f.session_id);
    // Anything before this incarnation's `spawned` marker is an earlier one's, replayed or still running
    if (s?.spawnSent) {
      if (!this.d.client.isAttached && (f.entry.k === 'turn_ended' || f.entry.k === 'turn_failed')) this.activeSinceHello.add(f.session_id);
      return s.mark(f);
    }
    if (s || f.entry.k === 'stopped' || this.dropped.has(f.session_id)) return;
    this.dropped.add(f.session_id);
    console.warn(`[host-client] dropping entries for unowned session ${f.session_id.slice(0, 8)}`);
  }

  async onLive(f: Extract<LiveFrame, { t: 'gate' | 'segment' }>): Promise<void> {
    if (f.t === 'gate') {
      // Before replay_done nothing says which sessions this daemon keeps
      if (!this.d.client.isAttached) return void this.replayedGates.push(f);
      return this.gate(f);
    }
    try {
      const s = this.sessions.get(f.session_id);
      if (!s?.opts.newTranscriptSegment) throw new Error('no live session for this segment');
      const { id, prepareSeed } = await s.opts.newTranscriptSegment();
      // Locally the seed is prepared when the first turn starts; with none sent yet, that turn brings its own
      this.d.client.answer(f.call_id, { id, ...(s.turnsSent ? { seed: prepareSeed(f.queued_seed) } : {}) });
    } catch (e) {
      this.d.client.answer(f.call_id, { error: (e as Error).message });
    }
  }

  private async gate(f: GateFrame): Promise<void> {
    this.pruneDecided();
    const known = this.gates.get(f.gate_id);
    if (known) {
      if (known.decision) this.sendDecide(f.gate_id, known.decision);
      return;
    }
    const cardMs = Date.parse(f.expires_at) - CARD_LEAD_MS - Date.now();
    // Replayed too late to be answered: a card now would only lapse
    if (cardMs <= 0) {
      this.retireCard(f.req, RETIRED.expired);
      return this.sendDecide(f.gate_id, { allow: false, reason: RETIRED.expired });
    }
    const g: DaemonGate = { frame: f, timer: setTimeout(() => this.expireCard(f.gate_id), cardMs) };
    g.timer.unref();
    this.gates.set(f.gate_id, g);
    const decision = await this.decide({ ...f.req, expiresAt: Date.parse(f.expires_at) - CARD_LEAD_MS });
    // Closed while it was being decided: the host has already answered the call
    if (this.gates.get(f.gate_id) !== g) return;
    g.decision = decision;
    this.sendDecide(f.gate_id, decision);
  }

  private sendDecide(gateId: string, d: GateDecision): void {
    this.d.client.send({ t: 'decide', gate_id: gateId, allow: d.allow, ...(!d.allow && d.reason ? { reason: d.reason } : {}) });
  }

  private expireCard(gateId: string): void {
    const g = this.gates.get(gateId);
    if (g && !g.decision) this.retireCard(g.frame.req, RETIRED.expired);
  }

  private retireCard(req: GateRequest, reason: string): void {
    if (req.toolUseId) this.d.queue?.().retireCall(req.sessionId, req.toolUseId, reason);
  }

  private dropGate(gateId: string): void {
    clearTimeout(this.gates.get(gateId)?.timer);
    this.gates.delete(gateId);
  }

  private pruneDecided(now = Date.now()): void {
    for (const [id, g] of this.gates) if (g.decision && Date.parse(g.frame.expires_at) + DECIDED_GRACE_MS < now) this.dropGate(id);
  }

  private async decide(req: GateRequest): Promise<GateDecision> {
    const s = this.sessions.get(req.sessionId) ?? this.aliases.get(req.sessionId);
    if (!s) return { allow: false, reason: 'Outpost has no live session for this call' };
    if (s.toolsHeld()) return { allow: false, reason: 'Runtime switch in progress' };
    s.gating++;
    try {
      // A card restored after a restart is answered through this gate instead of raising a second one
      const adopted = req.toolUseId ? this.d.queue?.().adopt(req.sessionId, req.toolUseId, req.expiresAt) : undefined;
      if (!adopted) return await this.d.host().gateToolCall(req);
      const d = await adopted;
      return d.allow ? { allow: true } : { allow: false, ...(d.reason ? { reason: d.reason } : {}) };
    } catch (e) {
      return { allow: false, reason: `Outpost could not decide this call: ${(e as Error).message}` };
    } finally {
      s.gating--;
    }
  }
}

class RemoteRuntime implements AgentRuntime {
  constructor(private readonly local: AgentRuntime, private readonly r: RemoteRuntimes) {}

  get id() { return this.local.id; }
  get label() { return this.local.label; }
  get capabilities() { return this.local.capabilities; }
  get available() { return this.local.available; }
  get transcripts() { return this.local.transcripts; }

  deliverActions(actionsDir: string): void {
    this.local.deliverActions(actionsDir);
  }

  contextWindowHint(cwd: string): number | null {
    return this.local.contextWindowHint(cwd);
  }

  start(opts: StartOpts, cb: StartCallbacks): RuntimeSession {
    if (!this.local.available) throw new Error(`Runtime ${this.local.id} is unavailable`);
    return this.r.start(this.local, opts, cb);
  }
}

class RemoteSession implements RuntimeSession {
  spawnSent = false;
  // The first_seq the spawn carried; this incarnation's `spawned` marker can't be numbered below it
  private minSeq = 0;
  // The seq of this incarnation's `spawned` marker; only entries after it are delivered
  private firstSeq?: number;
  timer?: NodeJS.Timeout;
  gating = 0;
  turnsSent = 0;
  // Undefined until the host's hold is known again after an adoption
  private held: boolean | undefined = false;
  private stopSent = false;
  private done = false;
  // The id callbacks report under, as ClaudeRuntime's logical() does locally: the spawn's, until /clear
  private logicalId: string;
  private readonly accepted = new Map<string, (deliveryId: string) => void>();
  private readonly openTools = new Set<string>();
  private settle!: () => void;
  private readonly settled = new Promise<void>((resolve) => { this.settle = resolve; });

  constructor(
    readonly id: string,
    readonly runtime: string,
    private readonly r: RemoteRuntimes,
    readonly opts: StartOpts,
    private readonly cb: StartCallbacks,
    // The host's runtimes have no action registry, so a non-Claude turn leaves here already expanded
    private readonly expand: boolean,
    private readonly nativeId: string | undefined,
  ) {
    this.logicalId = id;
  }

  sent(firstSeq: number): void {
    clearTimeout(this.timer);
    this.spawnSent = true;
    this.minSeq = firstSeq;
  }

  // The host's running incarnation becomes this one: everything after the committed cursor is its
  adopted(lastSeq: number): void {
    clearTimeout(this.timer);
    this.spawnSent = true;
    this.minSeq = lastSeq;
    this.firstSeq = lastSeq;
    // The host's hold and turn count are unknown, so the next sync sends the hold and a segment rotation prepares a seed
    this.held = undefined;
    this.turnsSent = Math.max(this.turnsSent, 1);
  }

  mark(f: EventFrame): void {
    if (this.firstSeq !== undefined) {
      if (f.seq > this.firstSeq) this.entry(f.entry);
      return;
    }
    if (f.entry.k === 'spawned' && f.seq >= this.minSeq) this.firstSeq = f.seq;
  }

  sendTurn(turn: TurnInput, seed?: FirstTurnSeed): void {
    if (this.done) return;
    const frame: ServerFrame = {
      t: 'turn',
      session_id: this.id,
      turn_id: randomUUID(),
      text: this.expand ? expandActionTurn(turn.text, (n) => this.r.actionBody(n)) : turn.text,
      ...(turn.deliveryId ? { delivery_id: turn.deliveryId } : {}),
      ...(turn.retryDelivery !== undefined ? { retry_delivery: turn.retryDelivery } : {}),
      ...(turn.images ? { images: turn.images } : {}),
      ...(seed ? { seed } : {}),
    };
    try {
      this.r.send(frame);
    } catch (e) {
      if (!(e instanceof FrameTooLarge)) throw e;
      const message = `This message is too large to send to the session (${e.message})`;
      // The runtime never saw this seed, so the next turn may prepare a fresh one
      if (seed) this.cb.onSeedRejected?.(seed.token);
      this.cb.onError(message);
      this.r.host().onTurnFailed(this.logicalId, 'invalid_request', message);
      return;
    }
    this.turnsSent++;
    if (turn.deliveryId && turn.onAccepted) this.accepted.set(turn.deliveryId, turn.onAccepted);
  }

  hasPendingTools(): boolean {
    return this.openTools.size > 0 || this.gating > 0;
  }

  interrupt(): void {
    if (this.done) return;
    this.syncHeld();
    this.r.send({ t: 'interrupt', session_id: this.id });
  }

  async setModel(model: string | undefined): Promise<void> {
    if (this.done) return;
    if (!this.r.speaks(SET_MODEL_PROTOCOL)) {
      throw new Error('the session host predates mid-session model switching; rerun install/install.sh once its sessions finish');
    }
    this.r.send({ t: 'set_model', session_id: this.id, ...(model ? { model } : {}) });
  }

  kill(): Promise<void> {
    if (this.done) return this.settled;
    // Never spawned, or no host to tell: done now, and attach reconciliation stops anything the host still runs
    if (!this.spawnSent || !this.r.attached) {
      this.exit(null);
      return this.settled;
    }
    this.syncHeld();
    this.stopSent = true;
    this.r.send({ t: 'stop', session_id: this.id });
    return this.settled;
  }

  get holdUnknown(): boolean {
    return this.held === undefined;
  }

  toolsHeld(): boolean {
    this.syncHeld();
    return this.held === true;
  }

  // The host checks canStartTool synchronously, so a change here has to reach it as a frame
  syncHeld(): void {
    const held = this.opts.canStartTool?.() === false;
    if (held === this.held) return;
    this.held = held;
    this.r.send({ t: 'tools_held', session_id: this.id, held });
  }

  // A stop in flight can't be confirmed once the host is gone, and the host leaves a stopping session out of its hello
  detached(): void {
    if (this.stopSent) this.exit(null);
  }

  entry(e: OutEntry): void {
    if (this.done) return;
    switch (e.k) {
      case 'canonical': {
        const ev = e.event;
        if ((ev.type === 'item.started' || ev.type === 'item.updated' || ev.type === 'item.completed') && ev.item.type === 'tool_call') {
          if (ev.item.status === 'inProgress') this.openTools.add(ev.item.id);
          else this.openTools.delete(ev.item.id);
        }
        if (ev.type === 'session.started' && !ev.subagent) {
          this.logicalId = ev.sessionId === this.id || ev.sessionId === this.nativeId ? this.id : ev.sessionId;
          if (this.logicalId !== this.id) this.r.alias(this, this.logicalId);
        }
        return this.cb.onEvent(ev);
      }
      case 'error': return this.cb.onError(e.message);
      case 'exit': return this.exit(e.code);
      case 'seed':
        if (e.outcome === 'accepted') return this.cb.onSeedAccepted?.(e.token);
        if (e.outcome === 'rejected') return this.cb.onSeedRejected?.(e.token);
        return this.cb.onSeedUncertain?.(e.token);
      case 'turn_accepted':
        this.accepted.get(e.delivery_id)?.(e.delivery_id);
        this.accepted.delete(e.delivery_id);
        return;
      case 'native_id': return this.opts.saveNativeId?.(e.native_id);
      case 'tool_failed': {
        const { k: _k, ...r } = e;
        return this.r.host().onToolFailed({ sessionId: this.logicalId, ...r });
      }
      case 'tool_completed': {
        const { k: _k, ...r } = e;
        return this.r.host().onToolCompleted({ sessionId: this.logicalId, ...r });
      }
      case 'turn_ended': return this.r.host().onTurnEnded(this.logicalId);
      case 'turn_failed': return this.r.host().onTurnFailed(this.logicalId, e.error, e.details);
      case 'usage': return this.r.host().onUsage(this.logicalId, e.usage);
      case 'spawn_failed': return this.fail(e.error);
      case 'stopped': return this.exit(null);
      case 'spawned': return;
    }
  }

  fail(message: string): void {
    if (this.done) return;
    this.cb.onError(message);
    this.exit(null);
  }

  lost(): void {
    this.fail('Session host lost this session');
  }

  // Every end reaches onExit once, as a local runtime's does, so SessionManager runs its finish path
  private exit(code: number | null): void {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    // Before onExit, so a respawn of the same id from inside it keeps its own queued frames
    this.r.forget(this);
    this.cb.onExit(code);
    this.settle();
  }
}
