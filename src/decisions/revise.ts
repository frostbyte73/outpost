import type { CheckedDecision, Named } from './check.js';
import type { ItemState } from './store.js';

// How a resubmit's items move against the open sequence's (storage.md D15)

export interface OldItem { authorId: string; state: ItemState; reason: string | null; choice: string; wasChoice: string | null; content: string }
export interface Revised { authorId: string; state: ItemState; reason: string | null; wasChoice: string | null; bump: boolean }

type Content = Pick<CheckedDecision, 'title' | 'choice' | 'alternatives' | 'noAlternative' | 'reasoning' | 'background' | 'refs' | 'dependsOn'>;

// call:<n>, comment:<n> and step:<n> name a position, which shifts when an earlier one goes; what they resolve to is what counts
const positional = /^(call|comment|step):/;

// What a verdict was given for: every field the author wrote, and each ref with what it resolved to
export function contentKey(d: Content): string {
  const refs = d.refs.map((r) => (positional.test(r.ref) ? r.hash : [r.ref, r.hash]));
  return JSON.stringify([d.title, d.choice, d.alternatives ?? null, d.noAlternative ?? null, d.reasoning, d.background ?? null, refs, d.dependsOn]);
}

// What a verdict carried across a Retry was given for: only what each ref resolved to, since a fresh author rewords freely
export function refsKey(d: Pick<Content, 'refs'>): string {
  return JSON.stringify(d.refs.map((r) => (positional.test(r.ref) ? r.hash : [r.ref, r.hash])));
}

const accepted = (s: ItemState) => s === 'accepted' || s === 'reworded';

// sentRejects: items rejected with their reject turn sent, so this resubmit answers them; a queued reject's item is left rejected
// key: what an item's verdict stands on, so a change to it reopens the item; old[].content holds the same key
export function reviseItems(old: OldItem[], next: CheckedDecision[], named: Named, sentRejects: ReadonlySet<string>, key: (d: Content) => string = contentKey):
  { items: Revised[]; dropped: string[]; noneOpen: boolean } {
  const prev = new Map(old.map((o) => [o.authorId, o]));
  const byId = new Map(next.map((d) => [d.authorId, d]));
  const roots = new Set([...named.changed, ...[...sentRejects].filter((id) => byId.has(id))]);

  // The root this item depends on, directly or through others; the lowest-positioned when several
  const rootOf = (id: string): CheckedDecision | undefined => {
    const seen = new Set<string>();
    let found: CheckedDecision | undefined;
    const stack = [...byId.get(id)!.dependsOn];
    while (stack.length) {
      const dep = stack.pop()!;
      if (seen.has(dep) || dep === id) continue;
      seen.add(dep);
      const d = byId.get(dep)!;
      if (roots.has(dep) && (!found || d.position < found.position)) found = d;
      stack.push(...d.dependsOn);
    }
    return found;
  };

  const items = next.map((d): Revised => {
    const id = d.authorId;
    const p = prev.get(id);
    if (!p || p.state === 'dropped') return { authorId: id, state: 'open', reason: null, wasChoice: null, bump: !!p };
    const at = (state: ItemState, reason: string | null, bump: boolean, wasChoice = p.wasChoice): Revised => ({ authorId: id, state, reason, wasChoice, bump });
    const moved = p.content !== key(d);
    if (named.changed.has(id)) return at('updated', null, true, p.choice);
    if (named.reworded.has(id) && accepted(p.state)) return at('reworded', null, moved);
    if (named.reworded.has(id) && p.state === 'rejected') return at('updated', null, true, p.choice);
    const sent = sentRejects.has(id);
    // A queued Reject still goes, unless the words it rejected are gone
    if (p.state === 'rejected' && !sent) return moved ? at('reopened', 'Changed without notice', true) : at('rejected', p.reason, false);
    if (accepted(p.state)) {
      const root = rootOf(id);
      if (root) return at('reopened', `Reopened: it depends on decision ${root.position}, which ${sentRejects.has(root.authorId) ? 'you rejected' : 'changed'}.`, moved);
      if (moved) return at('reopened', 'Changed without notice', true);
    }
    if (sent) return at('reopened', moved ? 'Changed without notice' : 'The author kept this as it was.', moved);
    return at(p.state, p.reason, moved);
  });
  const dropped = old.filter((o) => o.state !== 'dropped' && !byId.has(o.authorId)).map((o) => o.authorId);
  return { items, dropped, noneOpen: items.length > 0 && items.every((i) => accepted(i.state)) };
}
