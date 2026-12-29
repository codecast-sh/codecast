/**
 * A team machine member's git, applied by the member's own daemon.
 *
 * The join from the app runs memberGitScript as one of its steps
 * (team.ts applyMemberChange), but a member can become ready without that
 * join: a daemon a person started by hand under their own Linux user is linked
 * by its first beat (convex teamHosts.linkTeamHostBeat). So the daemon of every
 * member applies the same script to itself, idempotently, once per process,
 * and needs nothing from the admin daemon: it already runs as that user.
 *
 * Then the checkouts in the member's home whose origin is a GitHub ssh remote
 * move to the https form when the codecast App answers for that repository
 * (appCloneOrigin), which is how a cloned session's checkout is made. Only the
 * origin's URL changes, so the working tree and any uncommitted work are never
 * touched. A repository the App does not cover keeps its ssh origin and the
 * key that already reaches it, and an origin with its own pushurl is left as
 * the person set it.
 */
import { execFile } from "../proc.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { TeamHostMarker } from "@codecast/shared/contracts/teamHosts";
import { isSshRemote } from "../gitIdentity.js";
import { gitTry } from "../gitPlane.js";
import { parseOrigin } from "../cloud/gitOrigin.js";
import { readTeamHostMarker } from "./teamMarker.js";
import { osUserName } from "../agentEnv.js";

const execFileAsync = promisify(execFile);

/** How deep under the home a checkout is looked for: ~/repo and ~/work/repo. */
const CHECKOUT_DEPTH = 2;
const MAX_CHECKOUTS = 200;
/** A failed apply is tried again after this long, not on every beat. */
const RETRY_MS = 60 * 60_000;
/** A settled member's identity is read again this often: hiding the address (or showing it) changes the email commits go out under. */
const RECHECK_MS = 10 * 60_000;

/** Whether this beat looks at the member's git: an hour after a failure, ten minutes after a settled apply. */
export function memberGitDue(settled: boolean, lastTryAt: number, now: number): boolean {
  return now - lastTryAt >= (settled ? RECHECK_MS : RETRY_MS);
}

export interface MemberGitDeps {
  platform: NodeJS.Platform;
  marker: TeamHostMarker | null;
  user: string;
  home: string;
  /** Runs memberGitScript's text as this user and returns its stdout; throws on failure. */
  runScript: (script: string) => Promise<string>;
  /** The account's git name and email, as the join writes them (convex teamHosts.memberGitIdentity). */
  identity: () => Promise<{ name?: string; email?: string; replace_email?: string }>;
  /** The https origin when the App answers for this remote here, else undefined (cloud/gitCredential.ts appCloneOrigin). */
  appOrigin: (remote: string) => Promise<string | undefined>;
  log: (m: string) => void;
  /** The identity the last apply wrote (JSON): the same one again changes nothing, so a settled member is not re-applied. */
  lastIdentity?: string;
}

export type MemberGitResult =
  | { applied: false; reason: string }
  | { applied: true; switched: string[]; identity: string };

/** The git checkouts in a home: directories holding `.git`, at most CHECKOUT_DEPTH down, skipping dot directories. */
export function findCheckouts(home: string, depth = CHECKOUT_DEPTH): string[] {
  const found: string[] = [];
  const walk = (dir: string, left: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (found.length >= MAX_CHECKOUTS) return;
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
      const child = path.join(dir, e.name);
      if (fs.existsSync(path.join(child, ".git"))) found.push(child);
      else if (left > 1) walk(child, left - 1);
    }
  };
  walk(home, depth);
  return found.sort();
}

/** Point each checkout's GitHub ssh origin at its https form when the App covers it. Returns the checkouts it changed. */
export async function switchCoveredOrigins(
  roots: string[],
  appOrigin: MemberGitDeps["appOrigin"],
  log: MemberGitDeps["log"],
): Promise<string[]> {
  const switched: string[] = [];
  for (const root of roots) {
    const url = await gitTry(root, ["config", "--get", "remote.origin.url"]);
    if (!url || !isSshRemote(url) || parseOrigin(url)?.host !== "github.com") continue;
    if (await gitTry(root, ["config", "--get", "remote.origin.pushurl"])) continue;
    const https = await appOrigin(url).catch(() => undefined);
    if (!https) continue;
    if ((await gitTry(root, ["remote", "set-url", "origin", https])) === undefined) continue;
    log(`[MEMBER-GIT] ${root}: origin ${url} -> ${https}`);
    switched.push(root);
  }
  return switched;
}

/** The member's git setup on this team machine, or why it does not apply here. */
export async function applyMemberGit(deps: MemberGitDeps): Promise<MemberGitResult> {
  if (deps.platform !== "linux") return { applied: false, reason: "not linux" };
  if (!deps.marker?.key) return { applied: false, reason: "not a team machine" };
  // The admin is the box's provisioning user; its git is the box's own.
  if (deps.marker.admin === deps.user) return { applied: false, reason: "the admin user" };
  // The person's own name and email, as the join writes them, for a user with
  // none (or the placeholder); an identity they set themselves stays, except
  // the one written from their address before they hid it (replace_email).
  // Without the account's, the script would leave a user with none on the placeholder,
  // and commits pushed under it cannot be re-attributed, so this waits for the next try.
  const identity = await deps.identity();
  if (!identity.name || !identity.email) throw new Error("the account has no name and email to commit under");
  const written = JSON.stringify(identity);
  if (deps.lastIdentity === written) return { applied: false, reason: "unchanged" };
  const { memberGitScript } = await import("../browser/sharedHost.js");
  const out = await deps.runScript(memberGitScript(deps.user, identity, { keepExistingIdentity: true, replaceEmail: identity.replace_email }));
  if (!out.includes('"v":1')) throw new Error(`memberGitScript did not finish: ${out.slice(-300)}`);
  const switched = await switchCoveredOrigins(findCheckouts(deps.home), deps.appOrigin, deps.log);
  return { applied: true, switched, identity: written };
}

let settledFor: string | undefined;
let settledIdentity: string | undefined;
let running = false;
let lastTryAt = 0;

/**
 * The daemon's entry, called after every heartbeat: applies the member's git
 * for this box's key, again an hour after a failure, and again when the account's identity changed (every ten minutes it is read).
 * Never throws and never blocks the beat.
 */
export function ensureMemberGit(log: (m: string) => void, now = Date.now()): void {
  if (process.platform !== "linux" || running) return;
  const marker = readTeamHostMarker();
  const key = marker?.key;
  if (!key || !memberGitDue(settledFor === key, lastTryAt, now)) return;
  running = true;
  lastTryAt = now;
  void applyMemberGit({
    platform: process.platform,
    marker,
    user: osUserName(),
    home: os.homedir(),
    runScript: async (script) => (await execFileAsync("bash", ["-c", script], { encoding: "utf-8", timeout: 120_000, maxBuffer: 4 * 1024 * 1024 })).stdout,
    identity: async () => {
      const { convexClient } = await import("../remote/convexClient.js");
      const { client, token, api } = await convexClient();
      return (await client.query(api.teamHosts.memberGitIdentity, { api_token: token })) ?? {};
    },
    appOrigin: async (remote) => (await import("../cloud/gitCredential.js")).appCloneOrigin(remote),
    log,
    lastIdentity: settledFor === key ? settledIdentity : undefined,
  })
    .then((r) => {
      settledFor = key;
      if (r.applied) settledIdentity = r.identity;
      if (r.applied) log(`[MEMBER-GIT] git set up for this member${r.switched.length ? `; ${r.switched.length} origin(s) moved to https` : ""}`);
    })
    .catch((err) => log(`[MEMBER-GIT] failed, retrying in an hour: ${String(err).slice(0, 300)}`))
    .finally(() => { running = false; });
}
