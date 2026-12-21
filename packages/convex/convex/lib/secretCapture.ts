// Sign-ins saved from a person's own Chrome (docs/architecture/vault.md, Saved
// sign-ins; Access): which token writes count as the person's. A leaf: it
// imports no module that defines functions.

import type { Doc, Id } from "../_generated/dataModel";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { bareSite, chromeSigninRunSite } from "@codecast/shared/contracts/secrets";
import type { AccessInput } from "./secretAccess";

type SecretRow = Doc<"secrets">;

/**
 * A browser writes back every cookie it holds for a sign-in's sites, so the
 * sites are a person's decision: a token that could set them for the team
 * would plant a jar for a site and collect the real session of the next
 * teammate who signs in there. undefined when a person set them (signed in to
 * the app, or through a Save sign-in from my Chrome they asked a laptop for),
 * else the user whose token did; such a sign-in signs in and takes write-backs
 * only from that user's browsers until a person sets its sites.
 */
export async function scopedBy(ctx: any, userId: Id<"users">, person: boolean, sites: string[] | undefined): Promise<Id<"users"> | undefined> {
  if (person || !sites?.length || (await captureAskedFor(ctx, userId, sites))) return undefined;
  return userId;
}

/**
 * The pending vault_capture_signin of this person's that `ref` names, for these
 * sites and not yet spent: what lets a laptop's token write a restricted
 * sign-in's value for the person who asked on the web. One write spends it.
 */
export async function vouchFor(ctx: any, userId: Id<"users">, ref: string, row: SecretRow): Promise<Id<"daemon_commands"> | null> {
  const id = ctx.db.normalizeId("daemon_commands", ref);
  const c: Doc<"daemon_commands"> | null = id ? await ctx.db.get(id) : null;
  if (!c || String(c.user_id) !== String(userId) || c.command !== "vault_capture_signin" || !c.person_asked) return null;
  if (c.vouch_spent_at || c.executed_at || c.error || Date.now() - c.created_at > DAEMON_COMMAND_TTL_MS || !row.sites?.length) return null;
  return captureIsFor(c, row) ? c._id : null;
}

/**
 * The person's pressed Run of an agent's `cast vault save-signin <site> --from-chrome` card, still going, for
 * this row (its site, its `--name`, its `--team`/`--personal`) and not yet used: the write that run makes is the
 * person's, once, like a Save sign-in they pressed on the web (vouchFor).
 */
export async function runVouchFor(ctx: any, userId: Id<"users">, row: SecretRow): Promise<Id<"session_decisions"> | null> {
  if (!row.sites?.length) return null;
  const now = Date.now();
  const pressed: Doc<"session_decisions">[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_user_status_resolved", (q: any) => q.eq("user_id", userId).eq("status", "answered").gte("resolved_at", now - DAEMON_COMMAND_TTL_MS))
    .collect();
  for (const d of pressed) {
    if (d.vouch_spent_at || (d.run?.state !== "queued" && d.run?.state !== "running")) continue;
    const argv = d.run.argv;
    const site = chromeSigninRunSite(argv);
    const flag = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
    const workspace = flag("--team") ? `team:${flag("--team")}` : argv.includes("--personal") ? `user:${String(userId)}` : null;
    if (!site || workspace !== row.workspace || flag("--name") !== row.name) continue;
    if (row.sites.every((s) => bareSite(s) === bareSite(site))) return d._id;
  }
  return null;
}

/** Whether a capture command names this row: its site, its workspace, and its name when it gives one. */
function captureIsFor(c: Doc<"daemon_commands">, row: { name?: string; workspace: string; sites?: string[] }): boolean {
  try {
    const a = JSON.parse(c.args ?? "{}");
    const workspace = a.team_id ? `team:${a.team_id}` : a.personal ? `user:${String(c.user_id)}` : null;
    if (typeof a.site !== "string" || workspace !== row.workspace) return false;
    if (a.name && row.name !== undefined && a.name !== row.name) return false;
    return !!row.sites?.length && row.sites.every((s) => bareSite(s) === bareSite(a.site));
  } catch {
    return false;
  }
}

/**
 * The "Who can use it" a person picked for a Save sign-in on the web, from
 * their pending vault_capture_signin for these sites: the server applies it to
 * the sign-in their laptop creates, so a daemon that predates access (and
 * never forwards it) lands the sign-in restricted all the same.
 */
export async function captureAccessFor(ctx: any, userId: Id<"users">, row: { name: string; workspace: string; sites?: string[] }): Promise<AccessInput | null> {
  if (!row.sites?.length) return null;
  const now = Date.now();
  const pending: Doc<"daemon_commands">[] = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();
  for (const c of pending.reverse()) {
    if (c.command !== "vault_capture_signin" || !c.person_asked || now - c.created_at > DAEMON_COMMAND_TTL_MS || !captureIsFor(c, row)) continue;
    try {
      const a = JSON.parse(c.args ?? "{}");
      if (a.access) return a.access as AccessInput;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The person's own save from their Chrome still running for these sites: the
 * cookies their laptop stores with their token are theirs. Either Save sign-in
 * on the Vault page (requestSigninCapture's vault_capture_signin, pending until
 * the daemon reports it), or Run on an agent's `save-signin --from-chrome` card
 * (lib/commandRuns.ts: pressed by the person, signed in; its run_cast is acked
 * at start, so the decision's run state is what says it is still going).
 */
async function captureAskedFor(ctx: any, userId: Id<"users">, sites: string[]): Promise<boolean> {
  const now = Date.now();
  const forSites = (site: unknown) => typeof site === "string" && sites.every((s) => bareSite(s) === bareSite(site));
  const pending: Doc<"daemon_commands">[] = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();
  const fromVaultPage = pending.some((c) => {
    if (c.command !== "vault_capture_signin" || now - c.created_at > DAEMON_COMMAND_TTL_MS) return false;
    try {
      return forSites(JSON.parse(c.args ?? "{}").site);
    } catch {
      return false;
    }
  });
  if (fromVaultPage) return true;
  const pressed: Doc<"session_decisions">[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_user_status_resolved", (q: any) => q.eq("user_id", userId).eq("status", "answered").gte("resolved_at", now - DAEMON_COMMAND_TTL_MS))
    .collect();
  return pressed.some((d) => (d.run?.state === "queued" || d.run?.state === "running") && forSites(chromeSigninRunSite(d.run.argv)));
}
