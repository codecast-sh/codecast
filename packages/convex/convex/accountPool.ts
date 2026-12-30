// The account pool (ct-73280). Two separate things share one table:
//
// - The personal pool. Every Claude account one of a person's machines holds
//   with a setup-token reaches all of their machines by default, cloud hosts
//   included: a personal account_shares row (no team) that
//   ensurePersonalShares writes with no step from them. Its device_ids
//   narrows it to chosen machines (setAccountDevices).
// - Team pools. A person opens an account to a team the way device_shares
//   opens a machine: one row per account per team, written as a whole set by
//   setAccountShares, counted only while the contributor is on the team. It
//   reaches teammates' machines, and with the "line" label the line hosts.
//
// One of the owner's machines draws an account through exactly one row
// (servingRow), so it never holds two copies of it.
//
// The account's minted setup-token is the shared credential: a fixed one-year
// bearer that never rotates, so any number of machines can hold it without
// stranding a login. It never reaches the server in plain text. The holder
// (any of the contributor's machines that keeps the token, sealerFor) seals a
// copy to each drawing machine's provider_key_pubkey (account_pool_copies); that machine
// opens it and keeps the account as a `pool-…` profile, so the fleet store,
// pins and auto-switch treat it as one more saved account. Every read of a
// pool profile's meter goes through poolUsageOverlay, which keeps the newer
// of the holder's heartbeat and the drawing machine's probe.

import { loginFor, namerFor, personNamer } from "./lib/personNaming";
import { mutation, query } from "./functions";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { spendCapsOf, withSpendCap } from "./lib/spendCaps";
import { isTeamMember } from "./privacy";
import { profileCanRun, profileHasSetupToken, profileNeedsSignIn } from "./ccAccountsShared";
import { normalizeEmail } from "./lib/sessionAccount";
import { lineHostsRefuse } from "./ccSwitchAhead";
import { applyLimitMarks, noteMark, withLimitMark, type LimitMark, type LimitMarks } from "./lib/limitMarks";
export { normalizeEmail };
import { dayStartUtc } from "./lib/userSend";
import { isCiReservation, POOL_PROFILE_PREFIX, UNSAVED_LOGIN_NAME } from "@codecast/shared/contracts";
import { Share } from "./lib/personalShares";
import { poolMasks } from "./lib/poolLogins";
import { placerFor } from "./lib/accountSpread";

type Ctx = { db: any };

/** A machine that has not been seen for this long gets no copy. */
export const POOL_DEVICE_STALE_MS = 30 * 24 * 60 * 60 * 1000;
/** The per-person split covers this many trailing days. */
export const POOL_SPLIT_DAYS = 7;
/** A holder unseen this long stops sealing; another of the owner's machines with the token takes over. */
export const SEALER_STALE_MS = 3 * 24 * 60 * 60 * 1000;

/** The profile name a pool copy takes on a teammate's machine. The daemon
 *  suffixes it when the name is already taken there. */
export function poolProfileName(email: string): string {
  const local = normalizeEmail(email).split("@")[0].replace(/[^a-z0-9._-]/g, "") || "account";
  return `${POOL_PROFILE_PREFIX}${local}`.slice(0, 41);
}

/** The pool label that opens a share to the team's line hosts. */
export const LINE_POOL = "line";
/** The pool label that opens a share to all of the team's cloud hosts, line work or not. */
export const CLOUD_POOL = "cloud";
/** Every label a share may carry. */
export const POOL_LABELS: readonly string[] = [LINE_POOL, CLOUD_POOL];

type HoldingDevice = Pick<Doc<"devices">, "device_id" | "is_remote" | "line_slots" | "user_id">;

const runsLineWork = (device: Pick<Doc<"devices">, "is_remote" | "line_slots">) => !!device.is_remote && !!device.line_slots?.length;
const oldest = (rows: Share[]) => [...rows].sort((a, b) => a._creationTime - b._creationTime)[0];

/**
 * The one row of an account that puts it on one of its owner's machines: the
 * personal row when it reaches the machine (no device list, or the machine on
 * it); else, on a host running line work, the oldest line-labelled team row.
 * An account with no personal row yet (shared before the personal pool
 * existed) reaches the owner's machines through its oldest team row until
 * ensurePersonalShares writes one. `rows` is every row of the account's.
 */
export function servingRow(rows: Share[], device: HoldingDevice): Share | undefined {
  const personal = rows.find((r) => !r.team_id);
  if (personal) {
    if (!personal.device_ids || personal.device_ids.includes(device.device_id)) return personal;
  } else if (!runsLineWork(device)) {
    return oldest(rows);
  }
  if (!runsLineWork(device)) return undefined;
  return oldest(rows.filter((r) => r.team_id && r.pools?.includes(LINE_POOL)));
}

/** May this machine hold a copy of the share? One of the owner's through
 *  servingRow (`ownerRows`: every row of the account's). A teammate's: every
 *  personal machine of a team share, and a cloud host only when the share is
 *  in the cloud pool, or in the line pool and the host runs line work. A
 *  personal row reaches no one else. */
export function deviceMayHold(share: Share, device: HoldingDevice, ownerRows: Share[] = [share]): boolean {
  if (String(device.user_id) === String(share.user_id)) return servingRow(ownerRows, device)?._id === share._id;
  if (!share.team_id) return false;
  if (!device.is_remote || share.pools?.includes(CLOUD_POOL)) return true;
  return !!share.pools?.includes(LINE_POOL) && runsLineWork(device);
}

/** One account in one pool, as the web keys it before the server row exists. */
export const poolShareKey = (email: string, teamId?: string | null) => `${normalizeEmail(email)}|${teamId ?? "personal"}`;

/** Is this user on this team? PoolReads passes a memoized one. */
type MemberCheck = (userId: Id<"users">, teamId: Id<"teams">) => Promise<boolean>;

/** A team share counts while its contributor is still on its team; a personal one always. */
export async function shareCounts(
  ctx: Ctx,
  share: Share,
  member: MemberCheck = (u, t) => isTeamMember(ctx, u, t),
): Promise<boolean> {
  return !share.team_id || member(share.user_id, share.team_id);
}

/** May `userId`'s machines draw on this share? The owner's always; a
 *  teammate's while both people are on the team. */
export async function mayDraw(
  ctx: Ctx,
  share: Share,
  userId: Id<"users">,
  member: MemberCheck = (u, t) => isTeamMember(ctx, u, t),
): Promise<boolean> {
  if (String(userId) === String(share.user_id)) return true;
  if (!share.team_id) return false;
  return (await shareCounts(ctx, share, member)) && (await member(userId, share.team_id));
}

/** Every row of one account: what servingRow decides between. */
async function accountRows(ctx: Ctx, userId: Id<"users">, email: string): Promise<Share[]> {
  return ctx.db.query("account_shares").withIndex("by_user_email", (q: any) => q.eq("user_id", userId).eq("email", email)).collect();
}

/** The holder's own profile for the shared account, or undefined. */
function holderProfile(holder: Doc<"devices"> | null, email: string) {
  return holder?.cc_accounts?.profiles.find((p) => !p.pool_share_id && p.email && normalizeEmail(p.email) === email);
}

/** The machine keeps the account as its own login and that login can still
 *  run sessions. A dead own copy (its saved login refused, or its launch
 *  credential past its lifetime with no live setup-token) does not count, so
 *  the machine draws the pool's copy instead of losing the account. */
function keepsLiveOwnCopy(device: Doc<"devices">, email: string, now: number): boolean {
  const own = holderProfile(device, email);
  return !!own && profileCanRun(own, now);
}

/** A share by the id a heartbeat reported, or null for one that is gone or malformed. */
async function shareById(ctx: Ctx, id: string): Promise<Share | null> {
  try {
    const row = await ctx.db.get(id as Id<"account_shares">);
    return row && "holder_device_id" in row ? row : null;
  } catch {
    return null;
  }
}

async function ownerDevices(ctx: Ctx, userId: Id<"users">): Promise<Doc<"devices">[]> {
  return ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
}

/**
 * The machine that seals a share's copies, and whose meter is the account's:
 * the stored holder while it keeps a live setup-token and was seen lately,
 * else the owner's machine with one that was seen most recently, else the
 * stored holder (its copies stand; nobody can reseal). An account is never
 * stranded on one laptop.
 */
export function sealerFor(share: Pick<Share, "email" | "holder_device_id">, devices: Doc<"devices">[], now: number): Doc<"devices"> | null {
  const fresh = devices
    .filter((d) => profileHasSetupToken(holderProfile(d, share.email), now) && now - (d.last_seen ?? 0) < SEALER_STALE_MS)
    .sort((a, b) => (b.last_seen ?? 0) - (a.last_seen ?? 0));
  return fresh.find((d) => d.device_id === share.holder_device_id) ?? fresh[0] ?? devices.find((d) => d.device_id === share.holder_device_id) ?? null;
}

async function holderDevice(ctx: Ctx, share: Share, now = Date.now()): Promise<Doc<"devices"> | null> {
  return sealerFor(share, await ownerDevices(ctx, share.user_id), now);
}

/**
 * The rows one pool read keeps going back to, each read once. Overlaying a
 * machine's profiles asks, per pool copy and per unmeasured email, for the
 * holder's whole devices list (rows of several KB, up to ~70 KB), the viewer's
 * teams and every member of them, and the same membership checks again; the
 * web's account list overlays every machine it shows. Without this the same
 * rows were read dozens of times a call (listAccountProfiles: ~5.7 MB a call,
 * ~200 GB an hour). Only for reads with no write between them: a caller makes
 * one per query, or per overlay inside a mutation.
 */
export class PoolReads {
  private memo = new Map<string, Promise<any>>();
  /** `marked` false: meters as the machines read them, without the limits kept for their accounts. */
  constructor(readonly ctx: Ctx, private readonly marked = true) {}

  private once<T>(key: string, read: () => Promise<T>): Promise<T> {
    let hit = this.memo.get(key);
    if (!hit) {
      hit = read();
      this.memo.set(key, hit);
    }
    return hit;
  }

  /** Seed a user's devices the caller already read. */
  knowDevices(userId: Id<"users">, devices: Doc<"devices">[]): void {
    this.memo.set(`devices|${userId}`, Promise.resolve(devices));
  }

  devices(userId: Id<"users">): Promise<Doc<"devices">[]> {
    return this.once(`devices|${userId}`, () => ownerDevices(this.ctx, userId));
  }

  member(userId: Id<"users">, teamId: Id<"teams">): Promise<boolean> {
    return this.once(`member|${userId}|${teamId}`, () => isTeamMember(this.ctx, userId, teamId));
  }

  rows(userId: Id<"users">, email: string): Promise<Share[]> {
    return this.once(`rows|${userId}|${email}`, () => accountRows(this.ctx, userId, email));
  }

  share(id: string): Promise<Share | null> {
    return this.once(`share|${id}`, () => shareById(this.ctx, id));
  }

  /** The newest 5 hour limit on a login its owner holds (lib/limitMarks.ts). */
  limit(owner: Id<"users">, email: string): Promise<LimitMark | null> {
    if (!this.marked) return Promise.resolve(null);
    return this.once(`limit|${owner}|${email}`, () => this.ctx.db.query("account_limits").withIndex("by_user_email", (q: any) => q.eq("user_id", owner).eq("email", email)).first());
  }

  /** The user and everyone on a team with them. */
  teammates(userId: Id<"users">): Promise<string[]> {
    return this.once(`teammates|${userId}`, async () => {
      const ids = new Set<string>([String(userId)]);
      const memberships = await this.ctx.db
        .query("team_memberships")
        .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
        .collect();
      for (const membership of memberships) {
        if (!membership.team_id) continue;
        const members = await this.ctx.db
          .query("team_memberships")
          .withIndex("by_team_id", (q: any) => q.eq("team_id", membership.team_id))
          .collect();
        for (const member of members) ids.add(String(member.user_id));
      }
      return [...ids];
    });
  }

  /** mayDraw over memoized membership reads. */
  mayDraw(share: Share, userId: Id<"users">): Promise<boolean> {
    return mayDraw(this.ctx, share, userId, (u, t) => this.member(u, t));
  }

  async holder(share: Share, now = Date.now()): Promise<Doc<"devices"> | null> {
    return sealerFor(share, await this.devices(share.user_id), now);
  }
}

/**
 * The machines that should hold a copy of a share: every machine that may hold
 * it (deviceMayHold: the owner's through servingRow, a teammate's while
 * the share counts), can receive a sealed secret and was seen recently. Not a
 * machine that keeps the account as its own login, the sealer included.
 */
export async function eligibleTargets(ctx: Ctx, share: Share, now: number): Promise<Doc<"devices">[]> {
  const rows = await accountRows(ctx, share.user_id, share.email);
  const userIds = new Set<string>([String(share.user_id)]);
  if (share.team_id && (await shareCounts(ctx, share))) {
    const members = await ctx.db
      .query("team_memberships")
      .withIndex("by_team_id", (q: any) => q.eq("team_id", share.team_id))
      .collect();
    for (const m of members) userIds.add(String(m.user_id));
  }
  const out: Doc<"devices">[] = [];
  for (const uid of userIds) {
    const devices = await ownerDevices(ctx, uid as Id<"users">);
    for (const d of devices) {
      if (!deviceMayHold(share, d, rows) || !d.provider_key_pubkey || now - (d.last_seen ?? 0) > POOL_DEVICE_STALE_MS) continue;
      // A CI machine holds no one's account: nothing is sealed to it.
      if (isCiReservation(d)) continue;
      if (keepsLiveOwnCopy(d, share.email, now)) continue;
      out.push(d);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sharing (Settings → Claude Accounts pill, `cast accounts share`)
// ---------------------------------------------------------------------------

/**
 * Open one of the caller's accounts to exactly `teamIds` (empty closes it),
 * kept on `deviceId`. Same contract as performSetDeviceShares: the whole set
 * is written, so a toggle is idempotent and a retried dispatch lands the same
 * state. The account must be a saved profile on that machine with a live
 * setup-token, because the token is what travels. Closing deletes the team's
 * copies; each machine drops its profile on its next pool pass. The personal
 * row is not this function's: the owner's machines keep the account through
 * every change here. `pools` sets the
 * labels of the named teams' shares (POOL_LABELS; an empty list clears them);
 * a team it does not name keeps the labels it has.
 */
export async function performSetAccountShares(
  ctx: any,
  userId: Id<"users">,
  deviceId: string,
  emailIn: string,
  teamIds: string[],
  pools: Record<string, string[]> = {},
) {
  const email = normalizeEmail(emailIn);
  const wanted = new Set(teamIds);
  for (const labels of Object.values(pools)) {
    const unknown = labels.filter((l) => !POOL_LABELS.includes(l));
    if (unknown.length) throw new Error(`Unknown pool ${unknown.join(", ")} (known: ${POOL_LABELS.join(", ")})`);
  }
  const labelsFor = (teamId: string) => {
    const labels = [...new Set(pools[teamId] ?? [])].sort();
    return labels.length ? labels : undefined;
  };
  const existing = (await accountRows(ctx, userId, email)).filter((r) => r.team_id);
  if (wanted.size > 0) {
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId))
      .first();
    if (!device) throw new Error("Unknown device");
    const profile = holderProfile(device, email);
    if (!profile) throw new Error(`${email} is not a saved account on that machine`);
    if (!profileHasSetupToken(profile, Date.now())) {
      throw new Error(`${email} has no live setup-token on that machine. Mint one first (Settings → Claude Accounts → token)`);
    }
    for (const teamId of wanted) {
      if (!(await isTeamMember(ctx, userId, teamId as Id<"teams">))) {
        throw new Error("You can only share an account with a team you are on");
      }
    }
  }
  const have = new Set<string>();
  for (const row of existing) {
    const key = String(row.team_id);
    if (!wanted.has(key) || have.has(key)) {
      await deleteShare(ctx, row);
      continue;
    }
    have.add(key);
    await settleRow(ctx, row, { holder_device_id: deviceId, ...(key in pools ? { pools: labelsFor(key) } : {}) });
  }
  const now = Date.now();
  for (const teamId of wanted) {
    if (have.has(teamId)) continue;
    await ctx.db.insert("account_shares", {
      user_id: userId,
      provider: "claude",
      email,
      holder_device_id: deviceId,
      team_id: teamId as Id<"teams">,
      ...(labelsFor(teamId) ? { pools: labelsFor(teamId) } : {}),
      shared_at: now,
    });
  }
  return { email, shared_team_ids: [...wanted].sort() };
}

/** Patch a kept row. A holder change keeps every copy (the new holder
 *  reseals on its next pass when the stored time differs); a team or label
 *  change takes copies off machines that may no longer hold it. */
async function settleRow(ctx: any, row: Share, patch: Partial<Pick<Share, "holder_device_id" | "pools" | "device_ids">>) {
  const changed = (Object.keys(patch) as Array<keyof typeof patch>).filter((k) => JSON.stringify(row[k] ?? null) !== JSON.stringify(patch[k] ?? null));
  if (!changed.length) return;
  await ctx.db.patch(row._id, Object.fromEntries(changed.map((k) => [k, patch[k]])));
  if (changed.some((k) => k !== "holder_device_id")) await dropCopiesNoLongerHeld(ctx, { ...row, ...patch });
}

/** A label or device taken off a share takes its copies off the machines that
 *  may no longer hold it; each drops the profile on its next pool pass. */
async function dropCopiesNoLongerHeld(ctx: any, share: Share) {
  const rows = (await accountRows(ctx, share.user_id, share.email)).map((r) => (r._id === share._id ? share : r));
  const copies = await ctx.db.query("account_pool_copies").withIndex("by_share", (q: any) => q.eq("share_id", share._id)).collect();
  for (const c of copies) {
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q: any) => q.eq("user_id", c.user_id).eq("device_id", c.device_id))
      .first();
    if (device && !deviceMayHold(share, device, rows)) await ctx.db.delete(c._id);
  }
}

/**
 * Narrow one of the caller's accounts to `deviceIds` among their own
 * machines, or open it to all of them again (null). An empty list keeps it
 * only on the machines that hold it themselves. Teams and the line pool are
 * untouched: they are separate grants (setAccountShares). Copies on machines
 * taken off the list go now; each drops its profile on its next pool pass.
 */
export async function performSetAccountDevices(ctx: any, userId: Id<"users">, emailIn: string, deviceIds: string[] | null) {
  const email = normalizeEmail(emailIn);
  const personal = (await accountRows(ctx, userId, email)).find((r) => !r.team_id);
  if (!personal) throw new Error(`${email} is not in your pool: none of your machines holds it with a setup-token`);
  let next: string[] | undefined;
  if (deviceIds) {
    const mine = new Set((await ownerDevices(ctx, userId)).map((d) => d.device_id));
    const unknown = deviceIds.filter((id) => !mine.has(id));
    if (unknown.length) throw new Error(`Not your machine: ${unknown.join(", ")}`);
    next = [...new Set(deviceIds)].sort();
  }
  await settleRow(ctx, personal, { device_ids: next });
  return { email, device_ids: next ?? null };
}

/** `cast accounts devices`: the web writes the same fact through the store's
 *  setAccountDevices dispatch. */
export const setAccountDevices = mutation({
  args: { api_token: v.optional(v.string()), email: v.string(), device_ids: v.union(v.array(v.string()), v.null()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performSetAccountDevices(ctx, userId, args.email, args.device_ids);
  },
});

async function deleteShare(ctx: any, share: Share) {
  const copies = await ctx.db.query("account_pool_copies").withIndex("by_share", (q: any) => q.eq("share_id", share._id)).collect();
  for (const c of copies) await ctx.db.delete(c._id);
  await ctx.db.delete(share._id);
}

/** `cast accounts share`: the web writes the same fact through the store's
 *  setAccountShares dispatch. */
export const setAccountShares = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    email: v.string(),
    team_ids: v.array(v.string()),
    // Team id -> pool labels for that team's share (performSetAccountShares).
    pools: v.optional(v.record(v.string(), v.array(v.string()))),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performSetAccountShares(ctx, userId, args.device_id, args.email, args.team_ids, args.pools);
  },
});

// ---------------------------------------------------------------------------
// The daemon's pool pass
// ---------------------------------------------------------------------------

/**
 * What one machine must do for the pool, asked each pass: as the sealer of an
 * account (sealerFor), which machines still need a sealed copy of it (with
 * their public keys); as a drawer, the copies sealed to it. A share it may no
 * longer draw on returns nothing, so the machine drops its copy. Ciphertext
 * is returned only to the machine it was sealed to.
 */
export const poolForDevice = query({
  args: { api_token: v.optional(v.string()), device_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const now = Date.now();
    const devices = await ownerDevices(ctx, userId);
    const own: Share[] = await ctx.db.query("account_shares").withIndex("by_user_email", (q: any) => q.eq("user_id", userId)).collect();
    const held = own.filter((s) => sealerFor(s, devices, now)?.device_id === args.device_id);
    const rowsOf = (email: string) => own.filter((s) => s.email === email);
    const seal = [];
    for (const share of held) {
      const copies = await ctx.db.query("account_pool_copies").withIndex("by_share", (q: any) => q.eq("share_id", share._id)).collect();
      const targets = (await eligibleTargets(ctx, share, now)).map((d) => ({
        device_id: d.device_id,
        pubkey: d.provider_key_pubkey!,
        // A copy sealed to an older key of the machine counts as missing.
        token_stored_at: copies.find((c: any) => c.device_id === d.device_id && c.user_id === d.user_id && c.pubkey === d.provider_key_pubkey)?.token_stored_at ?? null,
      }));
      seal.push({ share_id: share._id, email: share.email, targets });
    }
    const mine = await ctx.db
      .query("account_pool_copies")
      .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .collect();
    const self = devices.find((d) => d.device_id === args.device_id);
    // A CI machine draws nothing: answering no copies makes its daemon remove every pool profile it installed
    // (ccPool.ts runPoolPass), with the cast already on the host.
    if (isCiReservation(self)) return { seal, copies: [] };
    const copies = [];
    const masks = mine.length ? await poolMasks(ctx, userId) : null; // which logins this reader may not read, and the label that stands for each
    for (const copy of mine) {
      const share: Share | null = await ctx.db.get(copy.share_id);
      if (!share || !(await mayDraw(ctx, share, userId))) continue;
      // A host that stopped running line work, a share taken out of the line
      // pool, a machine taken off the account's device list, or a row of
      // one's own account that no longer serves this machine: drop the copy.
      // Kept while the row now serving the machine has no copy for it yet,
      // so a move between rows never leaves the machine without the account.
      const ownShare = share.user_id === userId;
      if (self && !deviceMayHold(share, self, ownShare ? rowsOf(share.email) : [share])) {
        const serving = ownShare ? servingRow(rowsOf(share.email), self) : undefined;
        if (!serving || mine.some((c: any) => c.share_id === serving._id)) continue;
      }
      const contributor = await ctx.db.get(share.user_id);
      const holder = holderProfile(ownShare ? sealerFor(share, devices, now) : await holderDevice(ctx, share, now), share.email);
      copies.push({
        share_id: share._id,
        // The login stays for the daemon. A person who hides it is named by their name, and the machine shows the copy by `label`.
        email: share.email, hidden: masks?.shareLabel(String(share._id)) !== undefined, label: masks?.profileLabel(String(share._id)),
        name: poolProfileName(await loginFor(namerFor(ctx, userId), share.email, contributor)),
        own: ownShare, // the daemon starts a signed-out machine on these only
        contributor_name: contributor ? await namerFor(ctx, userId).name(contributor) : "a teammate", // never an address the device's owner may not read
        tier: holder?.tier,
        subscription: holder?.subscription,
        token_stored_at: copy.token_stored_at,
        sealed: copy.sealed,
      });
    }
    return { seal, copies };
  },
});

/** The sealer hands over copies it sealed for some of a share's targets, and
 *  becomes the share's stored holder when it took over from another machine. */
export const storePoolCopies = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    share_id: v.id("account_shares"),
    token_stored_at: v.number(),
    copies: v.array(v.object({
      device_id: v.string(),
      sealed: v.object({ provider: v.string(), epk: v.string(), iv: v.string(), ct: v.string() }),
    })),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const share: Share | null = await ctx.db.get(args.share_id);
    const now = Date.now();
    if (!share || share.user_id !== userId || sealerFor(share, await ownerDevices(ctx, userId), now)?.device_id !== args.device_id) {
      throw new Error("Not this machine's shared account");
    }
    if (share.holder_device_id !== args.device_id) await ctx.db.patch(share._id, { holder_device_id: args.device_id });
    const targets = new Map((await eligibleTargets(ctx, share, now)).map((d) => [d.device_id, d]));
    const existing = await ctx.db.query("account_pool_copies").withIndex("by_share", (q: any) => q.eq("share_id", share._id)).collect();
    let stored = 0;
    for (const c of args.copies) {
      const device = targets.get(c.device_id);
      if (!device) continue;
      const row = { sealed: c.sealed, token_stored_at: args.token_stored_at, sealed_at: now, pubkey: device.provider_key_pubkey };
      const prior = existing.find((e: any) => e.device_id === c.device_id && e.user_id === device.user_id);
      if (prior) await ctx.db.patch(prior._id, row);
      else await ctx.db.insert("account_pool_copies", { share_id: share._id, user_id: device.user_id, device_id: c.device_id, ...row });
      stored++;
    }
    return { stored };
  },
});

// ---------------------------------------------------------------------------
// Reading the pool
// ---------------------------------------------------------------------------

function usageMeasured(usage: { fetched_at?: number } | null | undefined): boolean {
  return typeof usage?.fetched_at === "number" && usage.fetched_at > 0;
}

/** The meter a ranking reads. The holder's reading stands when it is at least
 *  as new as the drawer's. The drawer's stands when the drawer probed later,
 *  which is the reading taken after the fleet moved onto the copy. A tie keeps
 *  the holder: its OAuth meter is the better instrument. */
function accountUsage(holderUsage: any, drawerUsage: any): any {
  const holderAt = usageMeasured(holderUsage) ? holderUsage.fetched_at : 0;
  const drawerAt = usageMeasured(drawerUsage) ? drawerUsage.fetched_at : 0;
  if (holderAt > 0 && holderAt >= drawerAt) return holderUsage;
  return drawerUsage ?? holderUsage;
}

/** Newest holder meter for this email on any share the viewer may draw.
 *  One login is often two shares (a teammate's and the viewer's) plus a
 *  local copy the pool pass never stamped. A copy whose own holder has no
 *  reading must not be the meter: auto-switch scores "no reading" as unknown
 *  and leaves the account for whichever other login has a number. */
async function bestSharedUsage(reads: PoolReads, userId: Id<"users">, emails: readonly string[]): Promise<any | undefined> {
  const want = normalizeEmail(emails[0] ?? "");
  if (!want) return undefined;
  let best: { at: number; usage: any } | undefined;
  const marks: LimitMarks = new Map();
  for (const uid of await reads.teammates(userId)) {
    const seen = new Set<string>();
    for (const raw of emails) {
      for (const share of await reads.rows(uid as Id<"users">, raw)) {
        if (seen.has(String(share._id)) || normalizeEmail(share.email) !== want) continue;
        seen.add(String(share._id));
        if (!(await reads.mayDraw(share, userId))) continue;
        const holder = holderProfile(await reads.holder(share), share.email);
        noteMark(marks, want, await reads.limit(share.user_id, share.email));
        const usage = holder?.usage;
        const at = usage?.fetched_at;
        if (!usage || typeof at !== "number" || at <= 0) continue;
        if (!best || at > best.at) best = { at, usage };
      }
    }
  }
  return withLimitMark(best?.usage, marks.get(want), Date.now());
}

/** A profile of `email` that still has no reading takes the best holder meter
 *  any drawable share of that login has. Only pool copies, and local profiles
 *  named like one (`pool-…`), so an ordinary account that has not been probed
 *  yet does not pay for a team scan. */
async function fillUnmeasuredSharedUsage<P extends { name?: string; email?: string; pool_share_id?: string; usage?: any }>(
  reads: PoolReads,
  userId: Id<"users">,
  profiles: P[],
): Promise<P[]> {
  const poolEmails = new Set(
    profiles.filter((p) => p.pool_share_id && p.email).map((p) => normalizeEmail(p.email!)),
  );
  const rawByEmail = new Map<string, string[]>();
  const need = new Set<string>();
  for (const p of profiles) {
    if (!p.email || usageMeasured(p.usage)) continue;
    const key = normalizeEmail(p.email);
    const raws = rawByEmail.get(key) ?? [];
    if (!raws.includes(p.email)) raws.push(p.email);
    rawByEmail.set(key, raws);
    if (p.pool_share_id || poolEmails.has(key) || (p.name ?? "").startsWith("pool-")) need.add(key);
  }
  if (need.size === 0) return profiles;
  const meters = new Map<string, any>();
  for (const key of need) {
    const usage = await bestSharedUsage(reads, userId, rawByEmail.get(key) ?? []);
    if (usage) meters.set(key, usage);
  }
  if (meters.size === 0) return profiles;
  return profiles.map((p) => {
    if (!p.email || usageMeasured(p.usage)) return p;
    const usage = meters.get(normalizeEmail(p.email));
    return usage ? { ...p, usage } : p;
  });
}

/**
 * A machine's saved profiles with every pool copy read through its share.
 * The newer of the holder's meter and the drawer's probe stands, and the
 * holder stands on a tie. A weekly-limit or spend-limit banner still in a
 * parked session blocks the account whose week resets then, so a stale
 * sub-100 reading cannot be chosen again while that reset is ahead. Copies
 * whose share no longer counts for `userId` are left out. Auto-switch and
 * the web read a pool profile's usage only through here.
 */
export async function poolUsageOverlay<P extends { name?: string; email?: string; pool_share_id?: string; usage?: any; access_refused_at?: number | null }>(
  ctx: Ctx,
  userId: Id<"users">,
  profiles: readonly P[],
  // The user's spend caps when the caller already read them: spendCapsOf reads
  // up to 50 parked conversations, so a caller overlaying several machines
  // reads them once and passes them to each.
  caps?: number[],
  // Shared reads when the caller overlays several machines in one query.
  reads: PoolReads = new PoolReads(ctx),
): Promise<P[]> {
  const now = Date.now();
  const out: P[] = [];
  // A limit message counts for every copy of the login on this machine: its
  // own sign-in, and copies drawn through anyone's share.
  const marks: LimitMarks = new Map();
  for (const p of profiles) {
    if (!p.pool_share_id) {
      if (p.email) noteMark(marks, p.email, await reads.limit(userId, normalizeEmail(p.email)));
      out.push(p);
      continue;
    }
    const share = await reads.share(p.pool_share_id);
    if (!share || !(await reads.mayDraw(share, userId))) continue;
    noteMark(marks, share.email, await reads.limit(share.user_id, share.email));
    const holder = holderProfile(await reads.holder(share), share.email);
    // The holder's verdict on the account travels with its meter. A drawer
    // never probes a copy it is not running, so without this a copy whose
    // account lapsed kept its last reading (19% of the week, 74 hours old)
    // and ranked as the roomiest target: the fleet moved onto it and every
    // turn failed on "can't use your Claude subscription" (2026-12-18).
    // The copy's own setup-token is the holder's sealed one, so it cannot
    // vouch for the account: the copy reads as refused, which no live token
    // overrides (canCarrySessions).
    // The holder keeps the account's token, so a holder whose own login is
    // dead with no live setup-token (a refused refresh, or an organization
    // that refuses subscription access, which the heartbeat reports the same
    // way) means every copy it sealed is dead with it.
    const dead = p.access_refused_at ?? (profileNeedsSignIn(holder, Date.now()) ? holder?.login_expired_at : undefined);
    out.push({ ...p, usage: accountUsage(holder?.usage, p.usage), ...(dead ? { access_refused_at: dead } : {}) });
  }
  const filled = applyLimitMarks(await fillUnmeasuredSharedUsage(reads, userId, out), marks, now);
  return withSpendCap(filled, caps ?? await spendCapsOf(ctx, userId, Date.now()));
}

/**
 * One machine's accounts for `cast usage`, each with what auto-switch ranks it on.
 * A copy the caller may no longer draw is left out, and none tells its address.
 */
export const poolMetersForDevice = query({
  args: { api_token: v.optional(v.string()), device_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const device = (await ownerDevices(ctx, userId)).find((d) => d.device_id === args.device_id);
    const { profiles = [], active_email } = device?.cc_accounts ?? {};
    const unsaved = active_email && !profiles.some((p) => p.email === active_email) ? [{ name: UNSAVED_LOGIN_NAME, email: active_email }] : [];
    const [place, overlaid] = [await placerFor(ctx, device, Date.now()), await poolUsageOverlay(ctx, userId, [...profiles, ...unsaved] as typeof profiles)];
    return overlaid.map((p) => ({ name: p.name, pool_share_id: p.pool_share_id, ...(p.pool_share_id ? {} : { email: p.email }), usage: p.usage ?? null, ...place(p) }));
  },
});

/**
 * Every account in the pools of the viewer's teams, and the viewer's own
 * accounts in no team's pool (team_id null: their machines alone), with the
 * contributor, the sealer's meter, how many machines hold a copy, and who
 * spent it over the last POOL_SPLIT_DAYS. The per-person split is visible to
 * every member (sd-1687). Feeds the store's accountPool collection.
 */
export const listPool = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return [];
    const memberships = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
    const cutoff = dayStartUtc(Date.now() - (POOL_SPLIT_DAYS - 1) * 24 * 3600_000);
    const [namer, masks, reads] = [personNamer(ctx, userId), await poolMasks(ctx, userId), new PoolReads(ctx)];
    const names = new Map<string, string>();
    const nameOf = async (id: Id<"users">) => {
      const key = String(id);
      if (!names.has(key)) {
        const u = await ctx.db.get(id);
        names.set(key, u ? await namer.name(u) : "Someone");
      }
      return names.get(key)!;
    };
    const rowFor = async (share: Share, memberIds: Set<string>) => {
      const login = masks.shareLabel(share._id) ?? share.email; // a hider's own address is named by them, not shown
      const holder = holderProfile(await holderDevice(ctx, share), share.email);
      const copies = await ctx.db.query("account_pool_copies").withIndex("by_share", (q: any) => q.eq("share_id", share._id)).collect();
      const days = await ctx.db
        .query("account_usage_daily")
        .withIndex("by_email_day", (q: any) => q.eq("email", share.email).gte("day_start", cutoff))
        .collect();
      const byUser = new Map<string, number>();
      for (const d of days) {
        if (!memberIds.has(String(d.user_id))) continue;
        byUser.set(String(d.user_id), (byUser.get(String(d.user_id)) ?? 0) + d.tokens);
      }
      const split = [];
      for (const [uid, tokens] of byUser) split.push({ user_id: uid, name: await nameOf(uid as Id<"users">), tokens });
      split.sort((a, b) => b.tokens - a.tokens);
      return {
        _id: share._id,
        // The natural key the web's optimistic share stub carries (rowKey).
        share_key: login === share.email ? poolShareKey(share.email, share.team_id) : `${share._id}|${share.team_id ?? "personal"}`,
        team_id: share.team_id ?? null,
        user_id: share.user_id,
        contributor_name: await nameOf(share.user_id),
        mine: share.user_id === userId,
        email: login,
        // No line host is moved onto it (accountSwitch reads the same rule).
        line_refused: lineHostsRefuse(share.email),
        pools: share.pools ?? [],
        // Personal rows: the machines it is narrowed to, or null for all of them.
        device_ids: share.device_ids ?? null,
        holder_device_id: share.holder_device_id,
        profile_name: holder?.name ? masks.profileLabel(String(share._id)) ?? holder.name : null, // a profile is named for a login the reader may not read, so it reads as its label
        tier: holder?.tier ?? null,
        subscription: holder?.subscription ?? null,
        usage: withLimitMark(holder?.usage, await reads.limit(share.user_id, share.email), Date.now()) ?? null,
        machines: copies.filter((c: any) => memberIds.has(String(c.user_id))).length,
        shared_at: share.shared_at,
        split,
      };
    };
    const rows = [];
    for (const m of memberships) {
      const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", m.team_id)).collect();
      const memberIds = new Set(members.map((x: any) => String(x.user_id)));
      const shares: Share[] = await ctx.db.query("account_shares").withIndex("by_team", (q: any) => q.eq("team_id", m.team_id)).collect();
      for (const share of shares) {
        if (memberIds.has(String(share.user_id))) rows.push(await rowFor(share, memberIds));
      }
    }
    const personal: Share[] = (await ctx.db
      .query("account_shares")
      .withIndex("by_user_email", (q: any) => q.eq("user_id", userId))
      .collect()).filter((s: Share) => !s.team_id);
    for (const share of personal) rows.push(await rowFor(share, new Set([String(userId)])));
    return rows;
  },
});
