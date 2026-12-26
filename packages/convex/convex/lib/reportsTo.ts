// Who a session reports to, and the line that tells it when that changes
// (sessionOwnership's reparent path): who made the change, what it did to the
// owners, and where the session's questions go now.
import type { Id } from "../_generated/dataModel";
import type { Namer } from "./personNaming";
import { personName, tellSession } from "./sessionTell";
import { ownersNow, type OwnersSnapshot } from "./ownersAudit";

export type ReportsTo =
  | { kind: "user"; user_id: Id<"users">; name: string }
  | { kind: "role"; role_id: Id<"org_roles">; short_id: string; handle: string; name: string }
  // Under the owners model: the session it works for (its parent, unreleased).
  | { kind: "session"; conversation_id: Id<"conversations">; short_id: string; name: string };

/** Who made a change, as the line the session reads names them: a person, an
 *  agent's session (this one, or another running as a person), or Codecast
 *  itself (a binding moved it, a migration). */
export type ChangeBy =
  | { kind: "person"; id: string; name: string }
  | { kind: "session"; short_id: string; runner: string; self: boolean }
  | { kind: "codecast" };

type Named = { id: string; name: string };

/** What a change did to the session's owners, by name: everyone who owns it
 *  now (or the team that does), who came, who went, and who owned it only as
 *  its starter and no longer does. `role` / `parent`: the change set its role
 *  or the session it works for. */
export type OwnersMove = {
  owners: Named[];
  team?: string | null;
  added: Named[];
  removed: Named[];
  dropped: Named[];
  role?: boolean;
  parent?: boolean;
};

export function changeByPhrase(by: ChangeBy): string {
  if (by.kind === "person") return by.name;
  if (by.kind === "codecast") return "Codecast";
  return by.self ? `This session (${by.short_id})` : `Session ${by.short_id}, running as ${by.runner},`;
}

const listOf = (names: string[]): string => names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
const owner = (n: number) => (n > 1 ? "owners" : "an owner");

// What the person did to the owner set, from who came and went.
function ownersDeed(by: ChangeBy, move: OwnersMove): string {
  const self = (list: Named[]) => by.kind === "person" && list.length === 1 && list[0].id === by.id;
  const deeds: string[] = [];
  if (move.added.length) deeds.push(self(move.added) ? "added themselves as an owner of this session" : `added ${listOf(move.added.map((p) => p.name))} as ${owner(move.added.length)} of this session`);
  if (move.removed.length) deeds.push(self(move.removed) ? "removed themselves as an owner of this session" : `removed ${listOf(move.removed.map((p) => p.name))} as ${owner(move.removed.length)} of this session`);
  return deeds.length ? deeds.join(" and ") : "changed this session's owners";
}

// Who its questions go to now, every owner named: a decision is asked of all
// of them (sessionDecisions peopleFor), so naming one would send the agent to
// the wrong person.
function ownersNowLine(move: OwnersMove): string {
  if (move.team) return `Everyone on ${move.team} owns it now: your questions and decisions go to them.`;
  const names = move.owners.map((p) => p.name);
  if (names.length === 0) return "Nobody owns it now.";
  if (names.length === 1) return `Its owner is now ${names[0]}: your questions and decisions go to them.`;
  return `Its owners are now ${listOf(names)}: your questions and decisions go to ${names.length === 2 ? "both" : "all"} of them.`;
}

export function reportsToLine(to: ReportsTo, opts: { note?: string; handoff?: string; by?: ChangeBy; move?: OwnersMove } = {}): string {
  const reach = to.kind === "role"
    ? `You now report to ${to.name} (@${to.handle}): what you need from a person goes to it first, and \`cast send @${to.handle}\` reaches it.`
    : to.kind === "session"
      ? `You now report to session ${to.short_id} “${to.name}”: your questions go to it, and \`cast send ${to.short_id}\` reaches it.`
      : `You now report to ${to.name}: your questions and decisions go to them.`;
  let head = reach;
  if (opts.by && opts.move) {
    const who = changeByPhrase(opts.by);
    if (to.kind === "user") {
      const dropped = opts.move.dropped.map((p) => `${p.name} no longer owns it.`);
      head = [`${who} ${ownersDeed(opts.by, opts.move)}.`, ...dropped, ownersNowLine(opts.move)].join(" ");
    } else {
      const deed = to.kind === "role" && opts.move.role ? `made ${to.name} (@${to.handle}) this session's role`
        : to.kind === "session" && opts.move.parent ? `made this session a worker of session ${to.short_id}`
        : ownersDeed(opts.by, opts.move);
      head = `${who} ${deed}. ${reach}`;
    }
  }
  const note = opts.note?.trim();
  const handoff = opts.handoff?.trim();
  return [head, note, handoff && `Note handed to ${to.name} with this session: "${handoff}"`].filter(Boolean).join(" ");
}

// Who a session reports to: its role, else (under the owners model,
// `ownersModel`) the session it works for, a live unreleased parent, else its
// primary owner (the owner_user_id cache, which the chart files by;
// syncPrimaryOwnerCache is its one writer).
// `read` is the doc read (a batch passes its memo, so a hundred sessions of
// one host read that host once); `row` is the conversation when the caller
// already holds it as it stands.
export async function reportsToOf(ctx: { db: any }, conversationId: Id<"conversations">, roleId: Id<"org_roles"> | undefined, known: { read?: (id: any) => Promise<any>; row?: any; ownersModel?: boolean } = {}): Promise<ReportsTo | null> {
  const read = known.read ?? ((id: any) => ctx.db.get(id));
  if (roleId) {
    const role = await read(roleId);
    if (role) return { kind: "role", role_id: role._id, short_id: role.short_id, handle: role.handle, name: role.name };
  }
  const row = known.row ?? await ctx.db.get(conversationId);
  if (known.ownersModel && row?.parent_conversation_id && row.parent_released_at == null) {
    const parent = await ctx.db.get(row.parent_conversation_id);
    if (parent && !parent.inbox_killed_at) return { kind: "session", conversation_id: parent._id, short_id: parent.short_id ?? String(parent._id).slice(0, 7), name: parent.title || "Untitled session" };
  }
  const primary = row?.owner_user_id;
  const user = primary ? await read(primary) : null;
  return user ? { kind: "user", user_id: user._id, name: personName(user) } : null;
}

/** `reportsToOf` as the reader of a screen sees it: a person is named the way the reader may read them. The line a session is told keeps the neutral name. */
export async function reportsToFor(ctx: { db: any }, r: ReportsTo | null, namer: Namer): Promise<ReportsTo | null> {
  return r?.kind === "user" ? { ...r, name: await namer.name(await ctx.db.get(r.user_id)) } : r;
}

export const reportsToKey = (r: ReportsTo | null): string => !r ? "" : r.kind === "role" ? `role:${r.role_id}` : r.kind === "session" ? `session:${r.conversation_id}` : `user:${r.user_id}`;

// ── Telling the session (sessionOwnership's reparent core) ───────────────────

// Moves no person made: Codecast signs the line the session reads.
const byCodecast = (via: string) => via === "binding" || via.startsWith("migration");

// Who owns it, as one comparable key: the people (the implicit starter
// included) or the team.
const ownersKey = (s: OwnersSnapshot): string => (s.team ? `team:${s.team}` : ownersNow(s).join(","));

// What a change did to the owners, by name, for the line the session reads.
export async function ownersMoveOf(read: (id: any) => Promise<any>, before: OwnersSnapshot, after: OwnersSnapshot): Promise<OwnersMove> {
  const was = ownersNow(before);
  const now = ownersNow(after);
  const gone = was.filter((id) => !now.includes(id));
  // The starter owned it only because nobody else did: an add that leaves
  // them out took nothing from them by name, so the line says they no longer
  // own it rather than that someone removed them.
  const dropped = gone.filter((id) => before.implicit === id && !before.people.includes(id));
  const named = async (ids: string[]) => Promise.all(ids.map(async (id) => ({ id, name: personName(await read(id)) })));
  return {
    owners: after.team ? [] : await named(now),
    team: after.team ? ((await read(after.team))?.name ?? "the team") : null,
    added: await named(now.filter((id) => !was.includes(id))),
    removed: await named(gone.filter((id) => !dropped.includes(id))),
    dropped: await named(dropped),
    role: after.role !== before.role,
    parent: after.parent !== before.parent,
  };
}

/** Tell the session what an owners change did: who made it (the person, the
 *  agent's session, or Codecast), every owner its questions go to now, and
 *  how to reach its role or parent. Told when who it reports to changed, and,
 *  while people own it, when who they are changed. Marked inform: it asks
 *  nothing of the agent. */
export async function tellOwnersMove(
  ctx: { db: any },
  authUserId: Id<"users">,
  conversation: any,
  m: {
    before: ReportsTo | null;
    after: ReportsTo | null;
    ownersBefore: OwnersSnapshot;
    ownersAfter: OwnersSnapshot;
    via: string;
    actor: any;
    sender: any | null;
    read: (id: any) => Promise<any>;
    note?: string;
    handoff?: string;
    fromSession?: string;
    keepsWait: boolean;
    /** Not woken for the line: it rides the session's next turn (sayIntoSession `hold`). */
    hold?: boolean;
  },
): Promise<{ sessions: number; roles: number; deferred?: number }> {
  const told: { sessions: number; roles: number; deferred?: number } = { sessions: 0, roles: 0 };
  const { after } = m;
  const peopleMoved = after?.kind === "user" && ownersKey(m.ownersBefore) !== ownersKey(m.ownersAfter);
  if (!after || (reportsToKey(after) === reportsToKey(m.before) && !peopleMoved)) return told;
  const by: ChangeBy = byCodecast(m.via) ? { kind: "codecast" }
    : m.sender ? { kind: "session", short_id: m.sender.short_id ?? String(m.sender._id).slice(0, 7), runner: personName(m.actor), self: String(m.sender._id) === String(conversation._id) }
    : { kind: "person", id: String(authUserId), name: personName(m.actor) };
  const line = reportsToLine(after, { note: m.note, handoff: m.handoff, by, move: await ownersMoveOf(m.read, m.ownersBefore, m.ownersAfter) });
  const how = await tellSession(ctx, authUserId, conversation, line, m.fromSession, reportsToKey(after), { actor: m.actor, sender: m.sender }, {
    keepsWait: m.keepsWait,
    hold: m.hold,
    intent: "inform",
    ...(by.kind === "codecast" ? { name: "Codecast" } : {}),
  });
  if (how === "deferred") told.deferred = 1; else told.sessions = 1;
  return told;
}
