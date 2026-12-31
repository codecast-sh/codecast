// Every change to who may use a secret ends here (docs/architecture/vault.md,
// Access): a secret's own access edit, a group's membership change, a group
// deleted, a member leaving the team. The caller writes its change and passes
// who could use the secret before; this works out who lost use and who gained
// it, marks the value exposed when someone who lost use is recorded as holding
// it, ends the approvals of the people who lost use, records the change on the
// secret, tells the managers about a widening they did not make, and moves the
// redaction version so every daemon refetches.

import type { Doc, Id } from "../_generated/dataModel";
import { emitNotification } from "../notificationRouter";
import { withdrawCore } from "../sessionDecisions";
import { joinNames } from "@codecast/shared/contracts/keyAccessCard";
import { bumpRedaction, recordSecretEvent, refreshApprovalDecision } from "./secretApprovals";
import { accessForWrite, peopleWith, teamAdmins, teamOfWorkspace, vaultAccessFor, type AccessInput } from "./secretAccess";
import { closeAsks, dropAccessAsks } from "./secretAccessAsks";
import { eventIn, valueWindows, type ValueWindow } from "./secretFeed";
import { displayName } from "./displayNames";
import { accessOf, ADMINS_NAME, isRestricted, ROLE_LABEL, type SecretAccess, type VaultRole } from "@codecast/shared/contracts/secretAccess";

type Ctx = { db: any };
type SecretRow = Doc<"secrets">;

/** The people who can use a row now, by id. */
export const usersWithUse = async (ctx: Ctx, row: Pick<SecretRow, "workspace" | "access">) => new Set((await peopleWith(ctx, row, "use")).map(String));

/** The people who can manage a row now, by id. */
export const usersWithManage = async (ctx: Ctx, row: Pick<SecretRow, "workspace" | "access">) => new Set((await peopleWith(ctx, row, "manage")).map(String));

/** Event kinds that put a value in a person's hands: their agents, their browser, their daemon or their screen. */
const HOLD_KINDS = ["read", "signed_in", "redaction_sync", "revealed"] as const;

/** Whether `userId` is recorded holding a value while it was current: an event of theirs inside one of its spans (valueWindows). */
async function held(ctx: Ctx, secretId: Id<"secrets">, userId: string, windows: ValueWindow[]): Promise<boolean> {
  for (const w of windows) if (await eventIn(ctx, secretId, userId as Id<"users">, HOLD_KINDS, w)) return true;
  return false;
}

/**
 * Mark exposure after people lost use: the current value when any of them is
 * recorded holding it since it was written, and each live kept version they
 * are recorded holding from before it was rotated away. Nobody recorded, no
 * mark. Returns how many of them hold the current value.
 */
async function markExposure(ctx: Ctx, row: SecretRow, losers: string[], now: number): Promise<number> {
  if (!losers.length || row.status !== "ready") return 0;
  let holders = 0;
  for (const u of losers) if (await held(ctx, row._id, u, valueWindows(row))) holders++;
  if (holders && !row.exposed_at) await ctx.db.patch(row._id, { exposed_at: now });
  // Each kept value was current from its stamp until its own rotation; one kept before the stamp takes the rotation before it
  // (or the secret's creation), which only starts earlier, so it marks more, never less.
  const versions: Doc<"secret_versions">[] = await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", row._id)).collect();
  for (const [i, ver] of versions.entries()) {
    if (ver.expires_at <= now || ver.exposed_at) continue;
    const from = ver.current_from ?? (i > 0 ? versions[i - 1].rotated_at : row.created_at);
    for (const u of losers) {
      if (await held(ctx, row._id, u, [{ from, before: ver.rotated_at }, ...(ver.earlier_windows ?? [])])) {
        await ctx.db.patch(ver._id, { exposed_at: now });
        break;
      }
    }
  }
  return holders;
}

/** End the approvals of people who lost use: their sessions read nothing more on them, and an open card covering only this secret is withdrawn.
 * With `page`, only that many approvals after a session (a secret has at most one per session). Returns how many it looked at, and the session to go on after, null once there are no more. With `leftAt` (they left the team) a Give for one of their sessions ends too, and one made since, after they came back, stays. */
async function endApprovalsOf(ctx: Ctx, row: SecretRow, losers: Set<string>, now: number, page?: { after?: Id<"conversations">; size: number; leftAt?: number }): Promise<{ looked: number; next: Id<"conversations"> | null }> {
  const query = ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q: any) => (page?.after ? q.eq("secret_id", row._id).gt("conversation_id", page.after) : q.eq("secret_id", row._id)));
  const approvals: Doc<"secret_approvals">[] = await (page ? query.take(page.size) : query.collect());
  for (const a of approvals) {
    const conversation: Doc<"conversations"> | null = await ctx.db.get(a.conversation_id);
    if (!conversation || !losers.has(String(conversation.user_id))) continue;
    // A give was made for someone without use: losing use they never had changes nothing about it.
    if (page?.leftAt ? a.at > page.leftAt : a.via === "give") continue;
    await ctx.db.delete(a._id);
    if (a.status !== "pending") continue;
    if (await refreshApprovalDecision(ctx, a.decision_id)) continue;
    const decision = await ctx.db.get(a.decision_id);
    if (decision?.status === "pending") await withdrawCore(ctx as any, decision, now, undefined, `${row.name}'s access changed: you can no longer use it`);
  }
  return { looked: approvals.length, next: page && approvals.length === page.size ? approvals.at(-1)!.conversation_id : null };
}

/**
 * After a change to who may use `row`: everything that follows from it.
 * `before` is the people with use before the write; `managersBefore` the
 * people with manage, to tell whether the actor widened something they did
 * not manage (an admin's override).
 */
export async function afterAccessChange(
  ctx: Ctx,
  rowId: Id<"secrets">,
  before: Set<string>,
  managersBefore: Set<string>,
  actor: Id<"users">,
  detail: string,
  // Their approvals end in pages of their own (settleMemberPage).
  approvalsLater = false,
): Promise<{ lost: string[]; gained: string[]; holders: number } | null> {
  const row: SecretRow | null = await ctx.db.get(rowId);
  if (!row) return null;
  const now = Date.now();
  const after = await usersWithUse(ctx, row);
  const lost = [...before].filter((u) => !after.has(u));
  const gained = [...after].filter((u) => !before.has(u));
  const holders = await markExposure(ctx, row, lost, now);
  if (lost.length && !approvalsLater) await endApprovalsOf(ctx, row, new Set(lost), now);
  await bumpRedaction(ctx, row.workspace);
  await recordSecretEvent(ctx, row, "access_changed", { actor, detail });
  // A change by someone who did not manage it (an admin's override, a group edit) is told to the people who do,
  // a raise from use to manage (or a drop from it) included.
  const managersAfter = await usersWithManage(ctx, row);
  const madeManager = [...managersAfter].filter((u) => !managersBefore.has(u) && !gained.includes(u));
  const unmadeManager = [...managersBefore].filter((u) => !managersAfter.has(u) && !lost.includes(u));
  if ((gained.length || lost.length || madeManager.length || unmadeManager.length) && !managersBefore.has(String(actor))) {
    const recipients = [...managersBefore].filter((u) => u !== String(actor)) as Id<"users">[];
    const what = gained.length ? `gave ${await namesFor(ctx, gained)} access to ${row.name}`
      : lost.length ? `took ${await namesFor(ctx, lost)} off ${row.name}`
      : madeManager.length ? `let ${await namesFor(ctx, madeManager)} manage ${row.name}`
      : `took manage of ${row.name} from ${await namesFor(ctx, unmadeManager)}`;
    if (recipients.length) await noticeManagers(ctx, row, actor, recipients, what);
  }
  return { lost, gained, holders };
}

const namesFor = async (ctx: Ctx, ids: string[]) =>
  joinNames(await Promise.all(ids.slice(0, 4).map(async (id) => displayName(await ctx.db.get(id as Id<"users">))))) + (ids.length > 4 ? ` and ${ids.length - 4} more` : "");

/** A notice to a secret's managers or admins, linking to the secret on the Vault page. */
export async function noticeManagers(ctx: Ctx, row: Pick<SecretRow, "workspace" | "short_id">, actor: Id<"users"> | undefined, recipients: Id<"users">[], message: string) {
  const teamId = teamOfWorkspace(row.workspace);
  if (!teamId || !recipients.length) return;
  await emitNotification(ctx as any, {
    event_type: "permission_request",
    ...(actor ? { actor_user_id: actor } : {}),
    entity_type: "team",
    entity_id: teamId,
    message,
    link: `/vault?s=${row.short_id}`,
    recipient_ids: recipients,
  } as any);
}

/** Each subject's role under an access, by a name a person reads: "Everyone", a group's name, a person's name. */
async function namedRoles(ctx: any, access: SecretAccess): Promise<Map<string, string>> {
  const out = new Map<string, string>([["Everyone", ROLE_LABEL[access.team].toLowerCase()]]);
  for (const g of access.grants) {
    const subject = g.to.admins ? ADMINS_NAME : g.to.group ? (await ctx.db.get(g.to.group))?.name ?? "A deleted group" : displayName(await ctx.db.get(g.to.user));
    out.set(subject, ROLE_LABEL[g.role].toLowerCase());
  }
  return out;
}

function describe(before: Map<string, string>, after: Map<string, string>): string {
  const parts: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(key);
    const now = after.get(key);
    if (was !== now) parts.push(`${key}: ${was ?? "no grant"} → ${now ?? "removed"}`);
  }
  return parts.join(" · ") || "unchanged";
}

/**
 * Write a secret's access and everything that follows (lib/secretAccessWrites).
 * Shared by setAccess and an access ask's Give always.
 */
export async function writeAccess(ctx: any, row: SecretRow, next: NonNullable<SecretRow["access"]>, actor: Id<"users">) {
  const before = await usersWithUse(ctx, row);
  const managersBefore = await usersWithManage(ctx, row);
  const detail = describe(await namedRoles(ctx, accessOf(row as any)), await namedRoles(ctx, next as any));
  await ctx.db.patch(row._id, { access: next, updated_by: actor, updated_at: Date.now() });
  const done = await afterAccessChange(ctx, row._id, before, managersBefore, actor, detail);
  // Whoever can use it now has their ask answered: its card closes and their sessions hear it is ready.
  if (done?.gained.length) await closeAsks(ctx, (await ctx.db.get(row._id))!, new Set(done.gained), actor, "given");
  return done;
}

// ── Admins only, a role change, leaving a team ───────────────────────────────

/** Secrets one page narrows, or settles for one person. One transaction may make 4,096 reads and a team can hold a thousand secrets, so no page does work that grows with the team's people: that is settleLost's. */
export const VAULT_PAGE = 10;

const teamPage = (ctx: Ctx, teamId: Id<"teams">, cursor: string | null) =>
  ctx.db.query("secrets").withIndex("by_workspace", (q: any) => q.eq("workspace", `team:${String(teamId)}`)).paginate({ numItems: VAULT_PAGE, cursor });

type Page = { cursor: string | null; done: boolean };

/** Whether admins only closes this secret: one open to the whole team. One already restricted keeps the people it names. */
export const closesToAdmins = (row: SecretRow) => !row.managed_by && !isRestricted(row.access as any);
/** Who keeps use of a secret that closes besides the admins: the person who asked for it, while it is still a request. */
export const askerKept = (row: SecretRow) => (row.status === "requested" ? row.requested_by : undefined);

/** What one page narrowed, and the people who lost use of it: settleLost follows it through. */
type Narrowed = { ids: Id<"secrets">[]; lost: Id<"users">[] };

/**
 * One page of a team's Vault becoming admins only (vaultAccess.setAdminsOnly):
 * each secret open to the whole team opens to its admins alone. One already
 * restricted keeps the people it names, and an open request its asker. Only
 * the access is written here, so the page costs the same in any team; what
 * follows for the people who lost use is settleLost's.
 */
export async function narrowToAdminsPage(ctx: Ctx, teamId: Id<"teams">, access: AccessInput, actor: Id<"users">, cursor: string | null): Promise<Page & Narrowed> {
  const workspace = `team:${String(teamId)}`;
  const page = await teamPage(ctx, teamId, cursor);
  const ids: Id<"secrets">[] = [];
  for (const row of page.page as SecretRow[]) {
    if (!closesToAdmins(row)) continue;
    const set = await accessForWrite(ctx, row.workspace, access, actor, Date.now(), undefined, askerKept(row));
    if ("error" in set) continue;
    await ctx.db.patch(row._id, { access: set.access, updated_by: actor, updated_at: Date.now() });
    await recordSecretEvent(ctx, row, "access_changed", { actor, detail: describe(await namedRoles(ctx, accessOf(row as any)), await namedRoles(ctx, set.access as any)) });
    ids.push(row._id);
  }
  if (ids.length) await bumpRedaction(ctx, workspace);
  const keeps = new Set((await teamAdmins(ctx, workspace)).map(String));
  const lost = ids.length ? (await peopleWith(ctx, { workspace } as SecretRow, "use")).filter((u) => !keeps.has(String(u))) : [];
  return { cursor: page.continueCursor, done: page.isDone, ids, lost };
}

/**
 * Where settleLost stopped: a secret in its list, and a person in its. The
 * secret's approvals come before its people: `approvals` is the session they
 * were gone through up to, null once all were, absent before any.
 */
export type LostAt = { secret: number; person: number; approvals?: Id<"conversations"> | null };
/** Reads one settleLost transaction aims at, well under the 4,096 it may make. */
export const LOST_READS = 800;
/** Approvals one read of them takes: a secret can keep any number, so they are gone through in pages of their own. */
export const APPROVALS_PAGE = 100;

/**
 * What follows for the people a page of narrowing took use from, on each of
 * its secrets: their approvals end, and a value they hold is marked out. It
 * reads per approval, then per person, per kind of event and per span a value was
 * current, so it stops at LOST_READS, in the middle of a secret if it must, and returns where
 * to go on, always further than it started. Someone given use again since is left alone.
 */
export async function settleLost(ctx: Ctx, { ids, lost }: Narrowed, at: LostAt): Promise<LostAt | null> {
  let spent = 0;
  for (let i = at.secret; i < ids.length; i++) {
    const row: SecretRow | null = await ctx.db.get(ids[i]!);
    if (!row) continue;
    const use = await usersWithUse(ctx, row);
    const without = (people: Id<"users">[]) => people.map(String).filter((u) => !use.has(u));
    const from: LostAt = i === at.secret ? at : { secret: i, person: 0 };
    let { person, approvals } = from;
    const losers = new Set(without(lost));
    while (approvals !== null) {
      if (spent >= LOST_READS) return { secret: i, person, ...(approvals ? { approvals } : {}) };
      const page = await endApprovalsOf(ctx, row, losers, Date.now(), { after: approvals, size: APPROVALS_PAGE });
      spent += 1 + 2 * page.looked;
      approvals = page.next;
    }
    spent += 5;
    if (row.status !== "ready") continue;
    const versions: Doc<"secret_versions">[] = await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", row._id)).collect();
    const each = HOLD_KINDS.length * [row, ...versions].reduce((n, v) => n + valueWindows(v).length, 0);
    while (person < lost.length) {
      if (spent >= LOST_READS) return { secret: i, person, approvals };
      const next = person + Math.max(1, Math.floor((LOST_READS - spent) / each));
      const people = lost.slice(person, next);
      await markExposure(ctx, (await ctx.db.get(row._id))!, without(people), Date.now());
      spent += each * people.length;
      person = next;
    }
  }
  return null;
}

/**
 * One page of what follows when a person starts or stops being an admin: on each secret with an admins grant, who could use and
 * manage it before is who can now, with this person as they were. The judge
 * already answers by their new role. `ids` are the secrets they lost: a secret keeps any number of approvals, so theirs end apart (endMemberApprovals).
 */
export async function settleMemberPage(ctx: Ctx, args: { userId: Id<"users">; teamId: Id<"teams">; wasAdmin: boolean; actor: Id<"users">; detail: string }, cursor: string | null): Promise<Page & { ids: Id<"secrets">[] }> {
  const who = String(args.userId);
  const ids: Id<"secrets">[] = [];
  const page = await teamPage(ctx, args.teamId, cursor);
  for (const row of page.page as SecretRow[]) {
    const admins = row.managed_by ? undefined : row.access?.grants.find((g) => g.to.admins);
    if (!admins) continue;
    const [use, manage] = [await usersWithUse(ctx, row), await usersWithManage(ctx, row)];
    const [useBefore, manageBefore] = [new Set(use), new Set(manage)];
    if (args.wasAdmin) {
      useBefore.add(who);
      if (admins.role === "manage") manageBefore.add(who);
    } else {
      // Newly an admin: what they hold without the admins grant is what they had.
      const without = { workspace: row.workspace, access: { ...row.access!, grants: row.access!.grants.filter((g) => !g.to.admins) } };
      if (!(await usersWithUse(ctx, without)).has(who)) useBefore.delete(who);
      if (!(await usersWithManage(ctx, without)).has(who)) manageBefore.delete(who);
    }
    if (useBefore.size === use.size && manageBefore.size === manage.size) continue;
    const done = await afterAccessChange(ctx, row._id, useBefore, manageBefore, args.actor, args.detail, true);
    if (done?.lost.length) ids.push(row._id);
    if (done?.gained.length) await closeAsks(ctx, (await ctx.db.get(row._id))!, new Set(done.gained), args.actor, "given");
  }
  return { cursor: page.continueCursor, done: page.isDone, ids };
}

/** One page of a person's approvals on a secret they lost: returns the session to go on after, null once done. Someone given use again since keeps theirs, unless they left. */
export async function endMemberApprovals(ctx: Ctx, secretId: Id<"secrets">, userId: Id<"users">, leftAt: number | undefined, after?: Id<"conversations">): Promise<Id<"conversations"> | null> {
  const row: SecretRow | null = await ctx.db.get(secretId);
  if (!row || (!leftAt && (await usersWithUse(ctx, row)).has(String(userId)))) return null;
  return (await endApprovalsOf(ctx, row, new Set([String(userId)]), Date.now(), { after, size: APPROVALS_PAGE, leftAt })).next;
}

/** A restricted secret of a team someone is leaving, and the role they had on it. */
export type LeftSecret = { id: Id<"secrets">; was: VaultRole };

/**
 * Before a membership ends, in its transaction: takes the person's direct
 * grants off the team's restricted secrets, so rejoining revives none, and
 * returns those secrets with the role the person had. Its reads do not grow
 * with the Vault: one for the secrets, a few for the person. The membership
 * ending is what stops their access; settleLeft follows each secret through.
 */
export async function vaultLeave(ctx: Ctx, userId: Id<"users">, teamId: Id<"teams">): Promise<LeftSecret[]> {
  const workspace = `team:${String(teamId)}`;
  const judge = await vaultAccessFor(ctx, userId);
  const rows: SecretRow[] = await ctx.db.query("secrets").withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).collect();
  const out: LeftSecret[] = [];
  for (const r of rows) {
    if (r.managed_by || !r.access || r.access.team === "manage") continue;
    out.push({ id: r._id, was: judge.roleOf(r) });
    const grants = r.access.grants.filter((g) => String(g.to.user ?? "") !== String(userId));
    if (grants.length !== r.access.grants.length) await ctx.db.patch(r._id, { access: { ...r.access, grants } });
  }
  if (out.length) await bumpRedaction(ctx, workspace);
  return out;
}

/**
 * What follows on the first few of the secrets someone left: their asks go,
 * each one they could use is settled as a narrowing, and the admins hear of
 * one left with nobody to manage it. Who has a secret now, and this person as
 * they were, is who had it before. Their approvals end apart
 * (endMemberApprovals). Returns how many of `left` it settled, at least one.
 */
export async function settleLeft(ctx: Ctx, left: LeftSecret[], userId: Id<"users">, actor: Id<"users">, detail: string): Promise<number> {
  const who = String(userId);
  let spent = 0;
  let done = 0;
  for (const { id, was } of left.slice(0, VAULT_PAGE)) {
    if (spent >= LOST_READS) break;
    done++;
    const row: SecretRow | null = await ctx.db.get(id);
    if (!row) continue;
    await dropAccessAsks(ctx, row._id, userId, `${row.name}: the person who asked left the team`);
    if (was === "none") continue;
    const [use, manage] = [await usersWithUse(ctx, row), await usersWithManage(ctx, row)];
    // A notice reads several rows for each manager it goes to.
    spent += 40 + 10 * manage.size;
    await afterAccessChange(ctx, row._id, new Set(use).add(who), was === "manage" ? new Set(manage).add(who) : manage, actor, detail, true);
    if (!manage.size) await noticeManagers(ctx, row, actor, await teamAdmins(ctx, row.workspace), `${row.name} has nobody left who can manage it: give someone Can manage`);
  }
  return done;
}
