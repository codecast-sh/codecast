// The owners audit: every change to who owns a session (its people, the team
// that owns it, its role, the session it works for) writes one
// `session_owners_changed` authority event in the change's own transaction
// (lib/authorityEvents.ts is the writer), naming who acted, the session, and
// its owners before and after. A change that leaves them as they were writes
// nothing.
//
// A change no person made (a binding filed it, its parent session ended, a
// migration) names the session's runner as the actor and says what made it
// in `via` (`binding`, `parent_ended`, `migration:<name>`): an authority row always
// names a person or a key. The owners a session is born with (its starter's
// row, a spawned peer's owners, a new seat's) are not a change and write no row.
//
// A gesture can reach the reparent core more than once for one session (an
// org undo puts rows back, then reparents): the outermost audit on a session
// is the one that records, so a gesture is one row. `ownersAuditMark` and
// `ownersAuditRestore` close what a call opened, even when it throws.
//
// A leaf: it imports sessionOwners.ts (itself a leaf) and the writer, never a
// module that defines functions.
import type { Id } from "../_generated/dataModel";
import { humanStarterUser, listSessionOwnerIds, listSessionTeamOwnerIds, ownersModelOn } from "../sessionOwners";
import { recordAuthorityEvent } from "./authorityEvents";

/** A session's owners as the audit stores them: user, team, role and
 *  conversation ids. `implicit` is the person who owns it only because
 *  nothing else does (its starter), under the rule its team runs. */
export type OwnersSnapshot = {
  people: string[];
  team?: string;
  role?: string;
  parent?: string;
  implicit?: string;
};

/** Who acted: the person, the session they acted from (an agent), and the API
 *  token they used when it was not a signed-in app window. */
export type OwnersActor = {
  user_id: Id<"users">;
  conversation_id?: Id<"conversations">;
  token_id?: Id<"api_tokens">;
};

type Ctx = { db: any };
type Read = (id: any) => Promise<any>;

/** The owner rows as the org log reads them (lib/orgChangeLog sessionParent):
 *  person ids, then `team:<id>` for a team that owns it. */
export async function ownerRefsOf(ctx: Ctx, conversationId: Id<"conversations">): Promise<string[]> {
  const people = (await listSessionOwnerIds(ctx, conversationId)).map(String);
  const teams = (await listSessionTeamOwnerIds(ctx, conversationId)).map((id) => `team:${String(id)}`);
  return [...people, ...teams];
}

export async function ownersSnapshot(ctx: Ctx, row: any, opts: { ownersModel: boolean; read?: Read; ownerRefs?: string[] }): Promise<OwnersSnapshot> {
  const refs = opts.ownerRefs ?? await ownerRefsOf(ctx, row._id);
  const people = refs.filter((r) => !r.startsWith("team:"));
  const team = refs.find((r) => r.startsWith("team:"))?.slice(5);
  const role = row.org_role_id ? String(row.org_role_id) : undefined;
  const parent = row.parent_conversation_id && row.parent_released_at == null ? String(row.parent_conversation_id) : undefined;
  let implicit: string | undefined;
  // The owners model's rule (shared ownersOf): a role or a parent owns it
  // instead. Off the model, the starter stands in whenever no person row does.
  if (!people.length && !team && (!opts.ownersModel || (!role && !parent && !row.role_started))) {
    const starter = opts.read ? await starterVia(opts.read, row) : await humanStarterUser(ctx, row);
    if (starter) implicit = String(starter._id);
  }
  return { people, ...(team ? { team } : {}), ...(role ? { role } : {}), ...(parent ? { parent } : {}), ...(implicit ? { implicit } : {}) };
}

// humanStarterUser through a batch's memoized reads (a takeover reads the same runner a hundred times).
async function starterVia(read: Read, row: any): Promise<any | null> {
  for (const id of [row.author_user_id, row.user_id]) {
    if (!id) continue;
    const user = await read(id);
    if (user && !user.is_bot) return user;
  }
  return null;
}

/** The door a public mutation names in its audit row: an API token (the CLI,
 *  a script) or a signed-in app window (web, desktop, phone). */
export const doorOf = (tokenId: unknown): "cli" | "app" => (tokenId ? "cli" : "app");

/** A public mutation's `via` and token, for the reparent core: `cli:own`, `app:set`. */
export const doorArgs = <T extends Id<"api_tokens"> | undefined>(tokenId: T, verb: string) => ({ via: `${doorOf(tokenId)}:${verb}`, token_id: tokenId });

/** Everyone who owns it, the implicit starter included. */
export const ownersNow = (s: OwnersSnapshot): string[] => (s.people.length ? s.people : s.implicit ? [s.implicit] : []);

const same = (a: OwnersSnapshot, b: OwnersSnapshot) => JSON.stringify(a) === JSON.stringify(b);

export async function recordOwnersChange(
  ctx: Ctx,
  ev: { actor: OwnersActor; conversation: any; before: OwnersSnapshot; after: OwnersSnapshot; via: string },
): Promise<boolean> {
  if (same(ev.before, ev.after)) return false;
  const was = new Set(ownersNow(ev.before));
  const now = new Set(ownersNow(ev.after));
  const added = [...now].filter((id) => !was.has(id));
  const removed = [...was].filter((id) => !now.has(id));
  // The one person it was about, for a reader filtering by person: the one
  // added, else the one removed.
  const target = added.length === 1 ? added[0] : !added.length && removed.length === 1 ? removed[0] : undefined;
  const role = ev.after.role !== ev.before.role ? ev.after.role ?? ev.before.role : undefined;
  await recordAuthorityEvent(ctx, {
    kind: "session_owners_changed",
    actor_user_id: ev.actor.user_id,
    ...(ev.actor.conversation_id ? { actor_conversation_id: ev.actor.conversation_id } : {}),
    ...(ev.actor.token_id ? { actor_token_id: ev.actor.token_id } : {}),
    conversation: ev.conversation,
    ...(target ? { target_user_id: target as Id<"users"> } : {}),
    ...(role ? { role_id: role } : {}),
    detail: { before: ev.before, after: ev.after, via: ev.via },
  });
  return true;
}

// ── One row per gesture ──────────────────────────────────────────────────────

const open = new WeakMap<object, Set<string>>();
const openSet = (ctx: object): Set<string> => {
  let set = open.get(ctx);
  if (!set) open.set(ctx, (set = new Set()));
  return set;
};

/** What is open now, to put back when a call returns or throws. */
export const ownersAuditMark = (ctx: object): string[] => [...openSet(ctx)];
export function ownersAuditRestore(ctx: object, mark: string[]): void {
  const set = openSet(ctx);
  set.clear();
  for (const id of mark) set.add(id);
}

/** Open the audit of one session's owners: the snapshot before, and `end`,
 *  which reads them after and records the change unless an outer audit of the
 *  same session will. `end` returns the after snapshot either way. A caller
 *  that already holds the owner rows (`ownerRefs`) or the row as it stands
 *  after the write passes them, and they are not read again: a takeover moves
 *  a hundred sessions in one transaction. */
export async function beginOwnersAudit(ctx: Ctx, row: any, opts: { ownersModel?: boolean; read?: Read; ownerRefs?: string[] } = {}) {
  const ownersModel = opts.ownersModel ?? await ownersModelOn(ctx, row);
  const set = openSet(ctx);
  const key = String(row._id);
  const outer = !set.has(key);
  set.add(key);
  const ownerRefs = opts.ownerRefs ?? await ownerRefsOf(ctx, row._id);
  const before = await ownersSnapshot(ctx, row, { ownersModel, read: opts.read, ownerRefs });
  return {
    before,
    ownerRefs,
    async end(actor: OwnersActor, via: string, known: { row?: any; ownerRefs?: string[] } = {}): Promise<{ after: OwnersSnapshot; row: any }> {
      const fresh = known.row ?? (await ctx.db.get(row._id)) ?? row;
      const after = await ownersSnapshot(ctx, fresh, { ownersModel, read: opts.read, ownerRefs: known.ownerRefs });
      if (outer) {
        set.delete(key);
        await recordOwnersChange(ctx, { actor, conversation: fresh, before, after, via });
      }
      return { after, row: fresh };
    },
  };
}

/** Run `run` and close every audit it opened, even when it throws. */
export async function ownersAuditScope<T>(ctx: object, run: () => Promise<T>): Promise<T> {
  const mark = ownersAuditMark(ctx);
  try {
    return await run();
  } finally {
    ownersAuditRestore(ctx, mark);
  }
}

/** Run a write to one session's owners as one audited change. A write that
 *  touches only the row (its role, its parent) says `rowsUnchanged`, and the
 *  owner rows are read once; `ownersModel` and `read` let a loop over many
 *  sessions resolve what they share once. */
export async function withOwnersAudit<T>(
  ctx: Ctx,
  row: any,
  actor: OwnersActor,
  via: string,
  run: () => Promise<T>,
  opts: { rowsUnchanged?: boolean; ownersModel?: boolean; read?: Read } = {},
): Promise<T> {
  return ownersAuditScope(ctx, async () => {
    const audit = await beginOwnersAudit(ctx, row, { ownersModel: opts.ownersModel, read: opts.read });
    const result = await run();
    await audit.end(actor, via, opts.rowsUnchanged ? { ownerRefs: audit.ownerRefs } : {});
    return result;
  });
}

/** Reads a loop over many sessions shares: docs it reads by id (their
 *  starters, a takeover's acting person), and whether each team runs the
 *  owners model, each read once. `seed` holds docs the caller already has. */
export function sharedOwnersReads(ctx: Ctx, seed: any[] = []): { read: Read; ownersModel: (row: any) => Promise<boolean> } {
  const docs = new Map<string, Promise<any>>(seed.map((d) => [String(d._id), Promise.resolve(d)]));
  const models = new Map<string, Promise<boolean>>();
  const read: Read = (id) => docs.get(String(id)) ?? docs.set(String(id), ctx.db.get(id)).get(String(id))!;
  const ownersModel = (row: any) => {
    const key = row.team_id ? `team:${row.team_id}` : `user:${row.user_id}`;
    return models.get(key) ?? models.set(key, ownersModelOn(ctx, row)).get(key)!;
  };
  return { read, ownersModel };
}
