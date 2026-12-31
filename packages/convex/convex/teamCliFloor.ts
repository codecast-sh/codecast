// A team's CLI floor and its fleet (ct-102483). A team forces its own members'
// machines onto a release without platform staff: the floor is set by a team
// admin, and no role holds it. The global min_cli_version stays staff-only
// (systemConfig.setMinCliVersion). Every device is held to the highest floor
// that applies to its owner (systemConfig.effectiveMinCliVersion).

import { v } from "convex/values";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { personNamer } from "./lib/personNaming";
import { workspaceAdmins } from "./lib/roleLadder";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { isBelowMinimum, isValidVersion, INVALID_VERSION_MESSAGE } from "@platform/flags";
import { getSystemConfig, highestFloor } from "./systemConfig";
import { deployByRef } from "./lib/deployRows";
import { workspaceGrantsAccess } from "./lib/access";
import { emitNotification } from "./notificationRouter";
import { isStaff } from "./lib/staff";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { installationCoversRepo } from "./githubApp";
import { CLI_RELEASE_LATEST_URL, CLI_RELEASE_REPOSITORY } from "@codecast/shared/contracts/deploys";

const FLEET_WINDOW_MS = 24 * 3600_000;

/** Whether the caller may move the team's floor and read its fleet: a team admin, whatever session or role they act from. */
export async function mayForceTeamFleet(ctx: any, userId: Id<"users">, teamId: Id<"teams">): Promise<boolean> {
  const m = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId)).first();
  return m?.role === "admin";
}

async function requireTeamFleet(ctx: any, args: { api_token?: string; team_id: Id<"teams"> }): Promise<Doc<"teams">> {
  const userId = await requireUserOrToken(ctx, args.api_token);
  const team: Doc<"teams"> | null = await ctx.db.get(args.team_id);
  if (!team || !(await mayForceTeamFleet(ctx, userId, args.team_id))) {
    throw new Error(`Forcing a team's machines onto a release is held by the team's admins`);
  }
  return team;
}

/** Raise the team's floor (`from_session` is accepted from running CLIs and ignored). Never lowers it: a finish that lands after a newer release's keeps the newer floor. */
export const set = mutation({
  args: { api_token: v.optional(v.string()), team_id: v.id("teams"), version: v.string(), from_session: v.optional(v.string()) },
  handler: async (ctx, args) => {
    if (!isValidVersion(args.version)) throw new Error(INVALID_VERSION_MESSAGE);
    const team = await requireTeamFleet(ctx, args);
    return await raiseFloor(ctx, team, args.version);
  },
});

async function raiseFloor(ctx: any, team: Doc<"teams">, version: string) {
  const standing = team.min_cli_version;
  if (standing && !isBelowMinimum(standing, version)) return { team: team.name, version: standing, changed: false };
  // Its time: the release sweep reports a machine still below it half an hour on.
  await ctx.db.patch(team._id, { min_cli_version: version, min_cli_version_at: Date.now() });
  return { team: team.name, version, changed: true };
}

/**
 * Every release of codecast's own CLI is forced as it goes live (Ashot,
 * 2026-12-29; deploys.md DP20): once the `cli` target's live reader reads a
 * new release, the floor of the team that ships it moves to that release. The
 * reader sees every publication, whether a Mac or GitHub's fallback cut it.
 * Any member can publish a target, so the version counts only when it was read
 * from codecast's own release document, never from an address a member chose.
 */
export async function forcePublishedRelease(ctx: any, t: Doc<"deploy_targets">, version: string | undefined): Promise<void> {
  if (t.name !== "cli" || !version || !RELEASE_VERSION.test(version)) return;
  if (t.live.kind !== "json" || t.live.url !== CLI_RELEASE_LATEST_URL || !(await isCodecastCliRelease(ctx, t))) return;
  const ws = parseWorkspaceKey(t.workspace);
  const team: Doc<"teams"> | null = ws?.type === "team" ? await ctx.db.get(ws.teamId) : null;
  if (team) await raiseFloor(ctx, team, version);
}

/**
 * Lower the team's floor to `version`, or clear it when none is given: a team
 * admin's alone. The way back from a floor
 * set past every published release, which no machine can reach.
 */
export const lower = mutation({
  args: { api_token: v.optional(v.string()), team_id: v.id("teams"), version: v.optional(v.string()) },
  handler: async (ctx, args) => {
    if (args.version !== undefined && !isValidVersion(args.version)) throw new Error(INVALID_VERSION_MESSAGE);
    const userId = await requireUserOrToken(ctx, args.api_token);
    const team: Doc<"teams"> | null = await ctx.db.get(args.team_id);
    const m = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", args.team_id)).first();
    if (!team || m?.role !== "admin") throw new Error("Lowering or clearing a team's CLI floor is held by the team's admins");
    const standing = team.min_cli_version ?? null;
    if (!standing || (args.version && !isBelowMinimum(args.version, standing))) return { team: team.name, version: standing, changed: false };
    await ctx.db.patch(team._id, args.version ? { min_cli_version: args.version, min_cli_version_at: Date.now() } : { min_cli_version: undefined, min_cli_version_at: undefined });
    return { team: team.name, version: args.version ?? null, changed: true };
  },
});

/**
 * The release a deploy's team machines were last forced onto: the floor they
 * are held to (the team's floor raised by the global one, else the global
 * one) and the sha of the live deploy of the same target that went out as
 * that version. The finish compares the daemon against that sha, not the
 * release just before, so a release that skipped its force is made up by the
 * next one that changes the daemon (releaseFinish.ts). `sha` null when no
 * such deploy is recorded.
 */
export const forcedRelease = query({
  args: { api_token: v.optional(v.string()), deploy: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const d = await deployByRef(ctx, args.deploy);
    if (!d || !(await workspaceGrantsAccess(ctx, userId, d.workspace))) return null;
    const team: Doc<"teams"> | null = d.team_id ? await ctx.db.get(d.team_id) : null;
    const global = await getSystemConfig(ctx, "min_cli_version");
    const floor = highestFloor([global, team?.min_cli_version]);
    const rows: Doc<"deploys">[] = await ctx.db.query("deploys").withIndex("by_workspace_target_created", (q: any) => q.eq("workspace", d.workspace).eq("target", d.target)).order("desc").take(FORCED_RELEASE_READ);
    for (const version of [...new Set([floor, global])]) {
      const hit = version ? rows.find((r) => r.status === "live" && r.version === version && r.sha) : undefined;
      if (hit) return { floor: version, sha: hit.sha!, deploy: hit.short_id };
    }
    return { floor, sha: null, deploy: null };
  },
});
const FORCED_RELEASE_READ = 200;

/** Notify a team's admins, the people who may raise its floor, unless one was told of this deploy in words starting
 *  the same (`head`). Returns how many were told. */
async function tellAdmins(ctx: any, teamId: Id<"teams">, deploy: string, head: string, rest: string): Promise<number> {
  const fresh: Id<"users">[] = [];
  for (const admin of await workspaceAdmins(ctx, teamId)) {
    const recent: Doc<"notifications">[] = await ctx.db.query("notifications").withIndex("by_recipient_created", (q: any) => q.eq("recipient_user_id", admin)).order("desc").take(NOTICES_READ);
    if (!recent.some((n) => n.entity_type === "deploy" && n.entity_id === deploy && n.message.startsWith(head))) fresh.push(admin);
  }
  if (!fresh.length) return 0;
  return (await emitNotification(ctx, { event_type: "deploy_behind", actor_name: "codecast", entity_type: "deploy", entity_id: deploy, link: "/deploys", message: `${head}${rest}`, recipient_ids: fresh })).notified;
}
const NOTICES_READ = 200;

/**
 * Tell the team's admins what a release's finish left undone: the force it
 * could not make (`not_forced` set), or else the team's machines still online
 * and below the release after the finish's wait. Any member may: the finish
 * runs as whoever shipped. The notice carries only what the server read
 * itself: the deploy must be a live `cli` deploy in this team's workspace that
 * the caller can read, its version and id come from that row, a refused force
 * says only that the floor was not raised (`not_forced`'s text, the CLI's
 * refusal, is not repeated), and laggards are counted, never named by the
 * labels, versions or errors members' machines wrote. Once per deploy and
 * kind. `told` is "admins", or null when there is nobody to tell or nothing
 * to say.
 */
export const tellRelease = mutation({
  // `version` and the text of `not_forced` are read from the deploy and ignored; running CLIs still send them.
  args: { api_token: v.optional(v.string()), team_id: v.id("teams"), deploy: v.string(), version: v.optional(v.string()), not_forced: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const d = await deployByRef(ctx, args.deploy);
    if (!d || !(await workspaceGrantsAccess(ctx, userId, d.workspace))) throw new Error(`No deploy ${args.deploy} you can read`);
    const ws = parseWorkspaceKey(d.workspace);
    if (ws?.type !== "team" || String(ws.teamId) !== String(args.team_id)) throw new Error(`${d.short_id} is not a deploy of this team`);
    if (d.target !== "cli" || d.status !== "live" || !d.version || !RELEASE_VERSION.test(d.version)) throw new Error(`${d.short_id} is not a live CLI release`);
    if (args.version !== undefined && args.version !== d.version) throw new Error(`${d.short_id} is release ${d.version}, not ${args.version}`);
    const team: Doc<"teams"> | null = await ctx.db.get(ws.teamId);
    if (!team) throw new Error(`${d.short_id}'s team is gone`);
    const version = d.version;
    if (args.not_forced !== undefined) {
      const told = await tellAdmins(ctx, team._id, d.short_id, `${d.short_id}: release ${version} changed the daemon`, `, but your team's machines were not forced onto it: the finish its sender ran could not raise the floor. Raise it with cast force-update ${version} --team ${team._id}.`);
      return { told: told ? ADMINS : null };
    }
    const lagging = (await teamFleet(ctx, team, version, Date.now())).lagging.length;
    if (!lagging) return { told: null };
    const told = await tellAdmins(ctx, team._id, d.short_id, `${d.short_id}: machines still below ${version}`, ` after the release's wait: ${lagging} of your team's are online. The deploy's note names them: cast line deploy show ${d.short_id}`);
    return { told: told ? ADMINS : null };
  },
});
/** What `told` answers: the CLI prints it after an @. */
const ADMINS = "admins";

/** A version a notice may carry: x.y.z, else "unknown" (a heartbeat's cli_version is the machine's own string). */
const shownVersion = (v: string | null | undefined) => (v && RELEASE_VERSION.test(v) ? v : "unknown");

/**
 * A release that changes the daemon, finished without raising the global
 * floor, forces only the deploy's own team. Forcing another team's machines
 * is that team's admins' call, so each other team that has set a floor of its
 * own (one that has not follows the global floor), whose floor is below the
 * release and whose members' machines (seen in the last day) run older, has
 * its admins told once per deploy with the command to do it. It notifies
 * people in every other such team, so only codecast's own CLI release may
 * ask: a `cli` deploy of CLI_RELEASE_REPOSITORY in a team workspace whose
 * team holds a GitHub App installation on that repository
 * (an install GitHub confirmed, where a deploy target's repository is only
 * what its publisher claimed), or any deploy when platform staff ask. The
 * message carries only the checked version, the deploy's id and the told
 * team's own id and numbers (a team's name is admin-written free text). Each team's fleet is read in a mutation of its
 * own (tellOtherTeam), so no one transaction reads every team's machines; the
 * caller learns only how many teams are being checked (`asked`).
 */
export const tellOtherTeams = mutation({
  args: { api_token: v.optional(v.string()), deploy: v.string(), version: v.string() },
  handler: async (ctx, args) => {
    if (!RELEASE_VERSION.test(args.version)) throw new Error(`${args.version} is not a release version (x.y.z)`);
    const userId = await requireUserOrToken(ctx, args.api_token);
    const d = await deployByRef(ctx, args.deploy);
    if (!d || !(await workspaceGrantsAccess(ctx, userId, d.workspace))) throw new Error(`No deploy ${args.deploy} you can read`);
    if (d.target !== "cli" || d.status !== "live" || d.version !== args.version) throw new Error(`${args.deploy} is not the live CLI release ${args.version}`);
    if (!isStaff(await ctx.db.get(userId)) && !(await isCodecastCliRelease(ctx, d))) {
      throw new Error(`${d.short_id} is not a release of codecast's CLI (${CLI_RELEASE_REPOSITORY}, from a team whose GitHub App installation covers it)`);
    }
    const global = await getSystemConfig(ctx, "min_cli_version");
    if (global && !isBelowMinimum(global, args.version)) return { asked: 0 };
    let asked = 0;
    const teams: Doc<"teams">[] = await ctx.db.query("teams").filter((q: any) => q.neq(q.field("min_cli_version"), undefined)).take(OTHER_TEAMS_MAX + 1);
    if (teams.length > OTHER_TEAMS_MAX) console.warn(`[teamCliFloor.tellOtherTeams] ${d.short_id}: more than ${OTHER_TEAMS_MAX} teams set a floor; only the first ${OTHER_TEAMS_MAX} are read`);
    for (const team of teams.slice(0, OTHER_TEAMS_MAX)) {
      if (d.team_id && String(team._id) === String(d.team_id)) continue;
      const floor = highestFloor([global, team.min_cli_version]);
      if (floor && !isBelowMinimum(floor, args.version)) continue;
      await ctx.scheduler.runAfter(0, internal.teamCliFloor.tellOtherTeam, { team_id: team._id, deploy: d.short_id, version: args.version });
      asked++;
    }
    return { asked };
  },
});

/** One other team's admins told of a release its machines run older than (tellOtherTeams checked the ask). */
export const tellOtherTeam = internalMutation({
  // `role_id`: calls queued before this went to admins name the team by its role. It says which team, and grants nothing.
  args: { team_id: v.optional(v.id("teams")), role_id: v.optional(v.id("org_roles")), deploy: v.string(), version: v.string() },
  handler: async (ctx, args) => {
    const named = args.role_id ? (await ctx.db.get(args.role_id))?.team_id : undefined;
    // Two different teams named: nobody is told, rather than the wrong one.
    if (args.team_id && args.role_id && String(named) !== String(args.team_id)) return;
    const teamId = args.team_id ?? named;
    const team: Doc<"teams"> | null = teamId ? await ctx.db.get(teamId) : null;
    if (!team) return;
    // Read again: the floors may have moved since the ask.
    const floor = highestFloor([await getSystemConfig(ctx, "min_cli_version"), team.min_cli_version]);
    if (floor && !isBelowMinimum(floor, args.version)) return;
    const f = await teamFleet(ctx, team, args.version, Date.now());
    const older = f.lagging.length + f.offline.length;
    if (!older) return;
    await tellAdmins(ctx, team._id, args.deploy, `CLI release ${args.version} (${args.deploy}) changes the running daemon.`, ` Your team's floor is ${floor ? shownVersion(floor) : "unset"}, and ${older} of its machines seen in the last day run older. Forcing them restarts each daemon and is your call: cast force-update ${args.version} --team ${team._id}`);
  },
});
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;
const OTHER_TEAMS_MAX = 200;

/** A deploy, or a deploy target, of codecast's own CLI release: of CLI_RELEASE_REPOSITORY, in a team workspace whose team's GitHub App installation covers that repository. */
async function isCodecastCliRelease(ctx: any, d: Pick<Doc<"deploys">, "repository" | "workspace">): Promise<boolean> {
  if (d.repository?.toLowerCase() !== CLI_RELEASE_REPOSITORY) return false;
  const ws = parseWorkspaceKey(d.workspace);
  if (ws?.type !== "team") return false;
  const installs: Doc<"github_app_installations">[] = await ctx.db.query("github_app_installations").withIndex("by_team_id", (q: any) => q.eq("team_id", ws.teamId)).collect();
  return installs.some((i) => installationCoversRepo(i, CLI_RELEASE_REPOSITORY));
}

export type FleetDevice = { id: Id<"devices">; device_id: string; label: string; owner: string; user_id: Id<"users">; cli_version: string | null; online: boolean; error: string | null };

/**
 * Which of the team's machines run `version`: every member's device seen in
 * the last day, split into those that took it, those online and still below
 * it (laggards), those below it and offline (they update when they wake), and
 * those that cannot update themselves (a source checkout, a managed install).
 * One with automatic updates off takes a forced release like any other.
 */
export const fleet = query({
  args: { api_token: v.optional(v.string()), team_id: v.id("teams"), version: v.string(), from_session: v.optional(v.string()) },
  handler: async (ctx, args) => teamFleet(ctx, await requireTeamFleet(ctx, args), args.version, Date.now(), await requireUserOrToken(ctx, args.api_token)),
});

/** The fleet read itself, unguarded: `fleet` checks the caller, the release sweep (releaseSweep.ts) reads its own team's. */
export async function teamFleet(ctx: any, team: Doc<"teams">, version: string, now: number, viewerId?: Id<"users">) {
  const namer = personNamer(ctx, viewerId);
  // Bounded, so one team's read stays far inside a transaction's read limit (about 6.6k documents at most).
  const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", team._id)).take(FLEET_MEMBERS_MAX);
  if (members.length === FLEET_MEMBERS_MAX) console.warn(`[teamCliFloor.teamFleet] ${team.name}: only the first ${FLEET_MEMBERS_MAX} members' machines are read`);
  const out = { team: team.name, version, floor: team.min_cli_version ?? null, took: [] as FleetDevice[], lagging: [] as FleetDevice[], offline: [] as FleetDevice[], cannot_update: [] as FleetDevice[] };
  for (const m of members) {
    const user = await ctx.db.get(m.user_id);
    const owner = user ? await namer.name(user) : "someone";
    // Newest registrations first: a machine still in use is rarely a member's oldest.
    const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", m.user_id)).order("desc").take(FLEET_DEVICES_PER_MEMBER);
    for (const d of devices) {
      if (!d.cli_version || now - d.last_seen > FLEET_WINDOW_MS) continue;
      const row: FleetDevice = { id: d._id, device_id: d.device_id, label: d.display_name ?? d.label, owner, user_id: m.user_id, cli_version: d.cli_version, online: now - d.last_seen < DEVICE_ONLINE_MS, error: d.update_error ?? null };
      if (!isBelowMinimum(d.cli_version, version)) out.took.push(row);
      else if (d.can_self_update === false || d.distribution === "source") out.cannot_update.push(row);
      else if (row.online) out.lagging.push(row);
      else out.offline.push(row);
    }
  }
  return out;
}
const FLEET_MEMBERS_MAX = 300;
const FLEET_DEVICES_PER_MEMBER = 20;
