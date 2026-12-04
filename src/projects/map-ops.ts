import type { ConcernCatalog } from './concerns.js';
import {
  KINDS, PROFILES, appetiteTypeError, concernEntryError, dependsOnCycle, fieldTypeError, findEntity,
  idPattern, levelRank, live, refTargets,
  type ConcernEntry, type Entity, type Kind, type Level, type ProjectMap, type Profile,
} from './map-model.js';

// Applies a planning step's ops to the map (docs/design/project-planning.md D3, D5). Every refusal here
// is one an op can trip on its own; whole-map completeness is map-check.ts's job, since a draft is
// allowed to be incomplete between turns.

export interface OpContext {
  // The levels this action writes. Shallower ones need `upstream`; deeper ones are refused.
  levels: Level[];
  // The milestone an L3 step specifies: L3 fields may only be written for it.
  milestone?: string;
  // A design step settles the concerns catalogued `owner: 'design'` at any level, upstream or not.
  owns?: 'design';
}

export interface Upstream { reason: string }

export type Op =
  | { op: 'upsert'; kind: Kind | 'project'; id?: string; tempId?: string; fields: Record<string, unknown>; upstream?: Upstream }
  | { op: 'drop'; kind: Kind; id: string; reason: string; upstream?: Upstream }
  | { op: 'concern'; id: string; state: ConcernEntry['state']; ref?: string; by?: string; reason?: string; upstream?: Upstream };

export interface ApplyResult {
  map: ProjectMap;
  // tempId → the id the daemon issued.
  ids: Record<string, string>;
  // The ops that changed a level above the step's own, for the draft pane's upstream section.
  upstream: Array<{ index: number; reason: string }>;
}

const TEMP_ID = /^\$[A-Za-z0-9_-]+$/;

class OpError extends Error {}

export function applyOps(base: ProjectMap, ops: unknown, ctx: OpContext, catalog: ConcernCatalog): ApplyResult | { error: string } {
  if (!Array.isArray(ops)) return { error: 'ops must be an array' };
  const map = structuredClone(base);
  const ids: Record<string, string> = {};
  const upstream: ApplyResult['upstream'] = [];
  for (let i = 0; i < ops.length; i++) {
    try {
      const op = ops[i] as Op;
      if (!op || typeof op !== 'object') throw new OpError('op must be an object');
      const up = upstreamOf(op);
      const wentUp = applyOne(map, op, ctx, catalog, ids, up);
      if (wentUp) upstream.push({ index: i, reason: up!.reason });
    } catch (e) {
      if (e instanceof OpError) return { error: `op ${i}: ${e.message}` };
      throw e;
    }
  }
  return { map, ids, upstream };
}

function upstreamOf(op: Op): Upstream | undefined {
  const up = (op as { upstream?: unknown }).upstream;
  if (up === undefined) return undefined;
  const reason = (up as { reason?: unknown } | null)?.reason;
  if (typeof reason !== 'string' || !reason.trim()) throw new OpError('upstream must be {reason: "<why this changes an earlier level>"}');
  return { reason };
}

// Returns true when the op wrote above the step's own levels.
function applyOne(map: ProjectMap, op: Op, ctx: OpContext, catalog: ConcernCatalog, ids: Record<string, string>, up: Upstream | undefined): boolean {
  const gate = new Ownership(ctx, up);
  switch (op.op) {
    case 'upsert':
      if (op.kind === 'project') upsertProject(map, op.fields, gate);
      else upsertEntity(map, op, ctx, gate, ids);
      break;
    case 'drop': dropEntity(map, op, gate); break;
    case 'concern': setConcern(map, op, gate, catalog, ctx); break;
    default: throw new OpError(`unknown op ${String((op as { op?: unknown }).op)}; use upsert, drop or concern`);
  }
  if (up && !gate.wentUp) throw new OpError('upstream is set but the op changes nothing above this step\'s level');
  return gate.wentUp;
}

class Ownership {
  wentUp = false;
  constructor(private ctx: OpContext, private up: Upstream | undefined) {}

  check(level: Level | null, what: string, opts: { deeper?: boolean } = {}): void {
    if (level === null) return;
    if (!this.ctx.levels.length) throw new OpError(`${what} is ${level}, and this step writes no planning level`);
    const ranks = this.ctx.levels.map(levelRank);
    const r = levelRank(level);
    if (r > Math.max(...ranks) && !opts.deeper) throw new OpError(`${what} is ${level}; this step writes ${this.ctx.levels.join('+')} and can't go deeper`);
    if (r < Math.min(...ranks)) {
      if (!this.up) throw new OpError(`${what} is ${level}, above this step's ${this.ctx.levels.join('+')}: mark the op upstream: {reason}`);
      this.wentUp = true;
    }
  }
}

function upsertProject(map: ProjectMap, fields: unknown, gate: Ownership): void {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new OpError('fields must be an object');
  for (const [k, v] of Object.entries(fields)) {
    gate.check('L0', `project.${k}`);
    if (k === 'appetite') {
      const err = appetiteTypeError(v);
      if (err) throw new OpError(err);
      map.appetite = v as ProjectMap['appetite'];
    } else if (k === 'profiles') {
      if (!Array.isArray(v) || !v.length || !v.every((p) => PROFILES.includes(p as Profile))) {
        throw new OpError(`profiles must be a non-empty subset of ${PROFILES.join(', ')}`);
      }
      map.profiles = [...new Set(v as Profile[])];
    } else {
      throw new OpError(`project has no field ${k}; it holds appetite and profiles`);
    }
  }
}

function frozen(map: ProjectMap, milestoneId: unknown): boolean {
  return typeof milestoneId === 'string' && findEntity(map, 'milestone', milestoneId)?.status === 'done';
}

function upsertEntity(
  map: ProjectMap, op: Extract<Op, { op: 'upsert' }>, ctx: OpContext, gate: Ownership, ids: Record<string, string>,
): void {
  const kind = op.kind as Kind;
  const spec = Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined;
  if (!spec) throw new OpError(`unknown kind ${String(op.kind)}`);
  if (!op.fields || typeof op.fields !== 'object' || Array.isArray(op.fields)) throw new OpError('fields must be an object');
  const list = map[spec.key];
  let entity = op.id !== undefined ? list.find((e) => e.id === op.id) : undefined;
  const creating = !entity;

  if (op.tempId !== undefined) {
    if (!creating) throw new OpError('tempId is only for creating an entity');
    if (typeof op.tempId !== 'string' || !TEMP_ID.test(op.tempId)) throw new OpError('tempId must look like $name');
    if (ids[op.tempId]) throw new OpError(`tempId ${op.tempId} is already used in this call`);
  }

  if (creating) {
    if (op.id !== undefined) {
      if (spec.id.numeric) throw new OpError(`${op.id} doesn't exist; ${kind} ids are issued by the daemon, so omit id to create one`);
      if (typeof op.id !== 'string' || !idPattern(kind).test(op.id)) throw new OpError(`a ${kind} id looks like ${spec.id.prefix}kebab-name`);
    } else if (!spec.id.numeric) {
      throw new OpError(`a new ${kind} needs an id like ${spec.id.prefix}kebab-name — it names the entity's file`);
    }
    gate.check(spec.level, `a new ${kind}`);
    entity = { id: op.id ?? nextId(map, kind) };
  } else if (entity!.dropped && op.fields.dropped !== false) {
    throw new OpError(`${entity!.id} is dropped; restore it with fields.dropped: false, or create a new one`);
  }

  const target = entity!;
  if (kind === 'milestone' && frozen(map, target.id)) throw new OpError(`${target.id} is done and frozen`);
  if (kind === 'feature' && frozen(map, target.slice)) throw new OpError(`${target.id} belongs to ${String(target.slice)}, which is done and frozen`);

  const next: Entity = { ...target };
  const l3Writes: string[] = [];
  for (const [field, raw] of Object.entries(op.fields)) {
    if (field === 'dropped') {
      if (raw !== false || !target.dropped) throw new OpError('dropped may only be set to false, to restore a dropped entity; use the drop op to drop');
      gate.check(spec.level, `restoring ${target.id}`);
      delete next.dropped;
      delete next.dropReason;
      continue;
    }
    const f = Object.hasOwn(spec.fields, field) ? spec.fields[field] : undefined;
    if (!f) throw new OpError(`${kind} has no field ${field}; it has ${Object.keys(spec.fields).join(', ')}`);
    gate.check(f.level, `${kind}.${field}`);
    if (f.level === 'L3') l3Writes.push(field);
    if (raw === null) {
      if (f.required) throw new OpError(`${kind}.${field} is required and can't be cleared`);
      delete next[field];
      continue;
    }
    const value = resolveTempIds(f.type.t, raw, ids);
    const err = fieldTypeError(field, f, value);
    if (err) throw new OpError(err);
    if (f.type.t === 'enum' && f.type.writable && !f.type.writable.includes(value as string)) {
      throw new OpError(`${field} may only be set to ${f.type.writable.join(' or ')} by a planning step`);
    }
    const targets = refTargets(f, value);
    if (targets) {
      for (const id of targets.ids) {
        const t = findEntity(map, targets.kind, id);
        if (!t) throw new OpError(`${field}: ${id} doesn't exist`);
        if (!live(t)) throw new OpError(`${field}: ${id} is dropped`);
        if (targets.kind === kind && id === target.id) throw new OpError(`${field} can't point at ${id} itself`);
      }
      if (field === 'slice' && frozen(map, value)) throw new OpError(`${String(value)} is done and frozen; it can't take new features`);
    }
    next[field] = value;
  }

  for (const [field, f] of Object.entries(spec.fields)) {
    if (f.required && next[field] === undefined) throw new OpError(`a ${kind} needs ${field}`);
  }
  if (kind === 'feature') checkScreenStates(map, next);
  for (const field of l3Writes) checkL3Scope(map, kind, next, field, ctx);

  if (creating) {
    list.push(next);
    if (op.tempId) ids[op.tempId] = next.id;
  } else {
    list[list.indexOf(target)] = next;
  }
  if (kind === 'milestone') {
    const cycle = dependsOnCycle(map.milestones);
    if (cycle) throw new OpError(`dependsOn cycle: ${cycle}`);
  }
}

function resolveTempIds(t: string, raw: unknown, ids: Record<string, string>): unknown {
  const swap = (v: unknown) => (typeof v === 'string' && v.startsWith('$') ? (ids[v] ?? v) : v);
  if (t === 'ref') return swap(raw);
  if (t === 'refs' && Array.isArray(raw)) return raw.map(swap);
  return raw;
}

function checkScreenStates(map: ProjectMap, feature: Entity): void {
  const entries = feature.screenStates as string[] | undefined;
  if (!entries) return;
  const used = (feature.screens as string[] | undefined) ?? [];
  for (const e of entries) {
    const [sid, state, ...extra] = e.split('#');
    if (!sid || !state || extra.length) throw new OpError(`screenStates entry "${e}" must be "<S-id>#<state>"`);
    if (!used.includes(sid)) throw new OpError(`screenStates: ${sid} is not in ${feature.id}'s screens`);
    const screen = findEntity(map, 'screen', sid);
    if (!screen || !live(screen)) throw new OpError(`screenStates: ${sid} doesn't exist or is dropped`);
    if (!((screen.states as string[] | undefined) ?? []).includes(state)) throw new OpError(`screenStates: ${sid} has no state "${state}"`);
  }
}

// L3 is written for the next milestone only — the rolling-wave rule, made mechanical.
function checkL3Scope(map: ProjectMap, kind: Kind, entity: Entity, field: string, ctx: OpContext): void {
  const m = ctx.milestone;
  if (!m) throw new OpError(`${kind}.${field} is L3, written only by a step specifying one milestone`);
  if (kind === 'feature' && entity.slice !== m) throw new OpError(`${entity.id} is in ${String(entity.slice ?? 'no slice')}; this step specifies ${m} only`);
  if (kind === 'milestone' && entity.id !== m) throw new OpError(`this step specifies ${m}, not ${entity.id}`);
}

function nextId(map: ProjectMap, kind: Kind): string {
  const spec = KINDS[kind];
  if (!spec.id.numeric) throw new Error('nextId on a slug kind');
  const { prefix, pad } = spec.id;
  // Dropped entities stay in the list, so the max covers every id ever issued.
  const max = map[spec.key].reduce((n, e) => Math.max(n, Number(e.id.slice(prefix.length)) || 0), 0);
  return `${prefix}${String(max + 1).padStart(pad, '0')}`;
}

function dropEntity(map: ProjectMap, op: Extract<Op, { op: 'drop' }>, gate: Ownership): void {
  const spec = Object.hasOwn(KINDS, op.kind) ? KINDS[op.kind] : undefined;
  if (!spec) throw new OpError(`unknown kind ${String(op.kind)}`);
  if (typeof op.reason !== 'string' || !op.reason.trim()) throw new OpError('drop needs a reason');
  const list = map[spec.key];
  const target = list.find((e) => e.id === op.id);
  if (!target) throw new OpError(`${String(op.id)} doesn't exist`);
  if (target.dropped) return;
  gate.check(spec.level, `dropping a ${op.kind}`);
  if (op.kind === 'milestone' && frozen(map, target.id)) throw new OpError(`${target.id} is done and frozen`);
  if (op.kind === 'feature' && frozen(map, target.slice)) throw new OpError(`${target.id} belongs to ${String(target.slice)}, which is done and frozen`);
  list[list.indexOf(target)] = { ...target, dropped: true, dropReason: op.reason };
}

function setConcern(map: ProjectMap, op: Extract<Op, { op: 'concern' }>, gate: Ownership, catalog: ConcernCatalog, ctx: OpContext): void {
  const def = typeof op.id === 'string' ? catalog.get(op.id) : undefined;
  if (!def) throw new OpError(`unknown concern ${String(op.id)}`);
  const entry: ConcernEntry = { id: op.id, state: op.state };
  if (op.ref !== undefined) entry.ref = op.ref;
  if (op.by !== undefined) entry.by = op.by;
  if (op.reason !== undefined) entry.reason = op.reason;
  const err = concernEntryError(entry);
  if (err) throw new OpError(err);
  // Settling a deeper concern early is fine; only revisiting a shallower one is an upstream change. So is
  // settling one the plan deferred to the very milestone this step specifies: that is the schedule kept.
  const existing = map.concerns.find((c) => c.id === entry.id);
  const scheduledHere = !!ctx.milestone && existing?.state === 'deferred' && existing.by === ctx.milestone && entry.state !== 'deferred';
  if (!scheduledHere && !(def.owner === 'design' && ctx.owns === 'design')) gate.check(def.level, `concern ${def.id}`, { deeper: true });
  if (entry.state === 'decided' && def.refPattern && !new RegExp(def.refPattern).test(entry.ref!)) {
    throw new OpError(`concern ${def.id} is settled only by evidence matching ${def.refPattern} — ${def.decides}`);
  }
  if (entry.state === 'deferred') {
    const m = findEntity(map, 'milestone', entry.by!);
    if (!m || !live(m)) throw new OpError(`concern ${def.id}: milestone ${entry.by} doesn't exist or is dropped`);
    if (m.status === 'done') throw new OpError(`concern ${def.id}: ${entry.by} is already done`);
  }
  const i = map.concerns.findIndex((c) => c.id === entry.id);
  if (i >= 0) map.concerns[i] = entry;
  else map.concerns.push(entry);
}
