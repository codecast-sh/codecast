/**
 * What this machine's checkouts look like to the rest of the team
 * (contracts/checkouts.ts, ct-98780): each root the level sweep visits, where
 * it stands against origin's default branch, the uncommitted work in it by the
 * session that wrote it (attribute.ts, as `cast ship checkout` reads it), and
 * the sweep's state on it. Reported when that changes, never every minute.
 *
 * A file a level has been held on for LEVEL_STUCK_FILE_MS asks for help,
 * once per writer and file: each session that last wrote some of the
 * conflicting files hears about those files only, as a machine wake with the
 * brief and merge files of levelConflicts.ts, and the files no session wrote
 * go to a finding on the repository's project. Nobody is asked twice about
 * the same file in one hold. The episode, who it has told
 * and who could never be told are kept on disk, so a daemon restart neither
 * forgets nor asks again.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { ownerOf, type LeadRole } from "@codecast/shared/contracts/orgLead";
import {
  CHECKOUT_IDLE_MS, CHECKOUT_PATHS_MAX, CHECKOUT_SESSIONS_MAX, checkoutHash, levelAskClientId, LEVEL_STUCK_FILE_MS,
  toldOf, type CheckoutLevel, type CheckoutReport, type CheckoutSession, type CheckoutTold,
} from "@codecast/shared/contracts/checkouts";
import { defaultConfigDir } from "../config/configDir.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { getAllSyncRecords } from "../syncLedger.js";
import { gitTry } from "../wipSnapshot.js";
import { attributeYielding, isMidTurn, relIn, yieldToLoop, type Attribution } from "./attribute.js";
import { heldBrief, type SendBrief } from "./levelConflicts.js";
import { checkoutLocation, directoryWorkspace } from "../directoryTeam.js";
import { isTransientSkip, levelOne, type LevelSweepOutcome } from "./levelSweep.js";
import { attributionSince, upstreamRef } from "./shipCheckout.js";

type Post = (urlPath: string, body: Record<string, unknown>) => Promise<any>;

/** A stuck level's ask waits for the writer to be known. */
class DeferFiling extends Error {}

/**
 * One root's stuck episode: the files, why, since when, who has been told (`filed`: an earlier daemon's single ask,
 * read as told), the writers the server will never deliver to (`unreachable`: not told, and not asked again), and how
 * many sends to each have failed in a row and when the next may go (`attempts`, by conversation; "" for the finding).
 */
type Episode = { key: string; files: string[]; reason: string; since: number; told?: CheckoutTold[]; unreachable?: string[]; attempts?: Record<string, { n: number; next: number }>; filed?: { at: number; to: "session"; conversation_id: string } | { at: number; to: "finding" } | null;
  /** When each file now held was first seen conflicting: its grace runs from then, not from the episode's start. */
  seen?: Record<string, number>;
  /** The files each reader has been told of (by conversation, "" for the finding): told again only about one it was not. */
  toldFiles?: Record<string, string[]>;
  /** When the clearing agent was started (startClearer), and its session: once an episode. `decision` is an older daemon's card. */
  owner?: { at: number; agent?: string | null; decision?: string | null } };

/** The last grouping of a root's uncommitted paths, kept while the same paths stay dirty (attribution reads every transcript). */
type Grouped = { sig: string; at: number; uncommitted: CheckoutReport["uncommitted"] };
type RootState = { levelled_at?: number; stuck?: Episode; hash?: string; grouped?: Grouped };

/** How long a grouping of unchanged dirty paths stands before it is read again (sessions move from working to finished). */
export const REGROUP_MS = 5 * 60_000;
type StateFile = { version: 1; roots: Record<string, RootState> };

const stateFile = () => path.join(defaultConfigDir(), "cache", "checkout-state.json");

export function loadCheckoutState(file = stateFile()): StateFile {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (data?.version === 1 && data.roots) return data;
  } catch {}
  return { version: 1, roots: {} };
}

export function saveCheckoutState(state: StateFile, file = stateFile()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

/**
 * The level state a sweep outcome leaves a root in; the same files refused again keep the episode they started. A skip
 * that passes on its own (a ship, a rebase, an unreadable HEAD) shows the checkout off but keeps the episode; a level,
 * or a skip that lasts (not enabled, a worktree, off the branch, holding commits), ends it.
 */
export function nextLevel(prev: RootState, o: LevelSweepOutcome, now: number): { level: CheckoutLevel; state: RootState } {
  if ("skipped" in o) {
    if (o.skipped === "level") return { level: { state: "level", levelled_at: prev.levelled_at ?? null }, state: { ...prev, stuck: undefined } };
    return { level: { state: "off", reason: o.skipped }, state: { ...prev, stuck: isTransientSkip(o.skipped) ? prev.stuck : undefined } };
  }
  const r = o.result;
  if (r.ok) return { level: { state: "level", levelled_at: now }, state: { ...prev, levelled_at: now, stuck: undefined } };
  const files = [...r.conflicts].sort();
  // The reason names the commit it was levelling to, which moves as main does: an episode with no files is its reason.
  const key = files.length ? files.join("\n") : (r.reason ?? "refused").replace(/\b[0-9a-f]{7,40}\b/g, "");
  const reason = r.reason ?? "refused";
  const prior = prev.stuck;
  // The hold lasts while any file it was held on still conflicts. In a busy checkout main adds files to the set and a
  // writer's fix drops some every few minutes, so an episode keyed by the exact set restarted its clock before
  // LEVEL_STUCK_FILE_MS and its writers were never told. Only a set sharing no file with the last starts a new one; a
  // refusal naming no file (HEAD moved under the level) leaves the episode as it was.
  const seenAt = (f: string) => prior?.seen?.[f] ?? (prior?.files.includes(f) ? prior.since : now);
  const seen = (held: string[]) => Object.fromEntries(held.map((f) => [f, seenAt(f)]));
  const stuck: Episode = prior && !files.length && prior.files.length ? { ...prior, reason }
    : prior && (prior.key === key || files.some((f) => prior.files.includes(f))) ? { ...prior, key, files, reason, seen: seen(files) }
    : { key, files, reason, since: now, told: [], seen: Object.fromEntries(files.map((f) => [f, now])) };
  return { level: { state: "stuck", files: stuck.files, reason, since: stuck.since, told: toldOf(stuck) }, state: { ...prev, stuck } };
}

const num = (s: string | null | undefined) => (s && /^\d+$/.test(s.trim()) ? Number(s.trim()) : null);

/** The uncommitted paths, repo-relative (renames by their new name). */
export async function dirtyPaths(root: string): Promise<string[]> {
  const out = (await gitTry(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"])) ?? "";
  const parts = out.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    // "XY path"; gitTry trims the output, so the first record may have lost a leading blank status column.
    const m = parts[i].match(/^(.{1,2}) (.+)$/s);
    if (!m) continue;
    paths.push(m[2]);
    // A rename or copy carries its old name as the next record.
    if (/[RC]/.test(m[1])) i++;
  }
  return paths;
}

/** The uncommitted work grouped by the session that wrote each path last, capped. */
export function groupUncommitted(paths: string[], a: Pick<Attribution, "owners">, now: number): CheckoutReport["uncommitted"] {
  const groups = new Map<string, { s: CheckoutSession; at: Map<string, number> }>();
  const unattributed: string[] = [];
  for (const p of paths) {
    const owner = a.owners.get(p);
    if (!owner) { unattributed.push(p); continue; }
    const key = owner.conversationId ?? owner.sessionId;
    let g = groups.get(key);
    if (!g) {
      const state = isMidTurn(owner) ? "working" : now - owner.lastActivity < CHECKOUT_IDLE_MS ? "idle" : "finished";
      g = { s: { conversation_id: owner.conversationId, session_id: owner.sessionId, client: owner.client, state, last_activity: Math.round(owner.lastActivity), paths: [], more: 0 }, at: new Map() };
      groups.set(key, g);
    }
    g.at.set(p, owner.edits.get(p) ?? 0);
  }
  const sessions = [...groups.values()]
    .map(({ s, at }) => {
      const ordered = [...at.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([p]) => p);
      return { ...s, paths: ordered.slice(0, CHECKOUT_PATHS_MAX), more: Math.max(0, ordered.length - CHECKOUT_PATHS_MAX) };
    })
    .sort((x, y) => y.last_activity - x.last_activity)
    .slice(0, CHECKOUT_SESSIONS_MAX);
  unattributed.sort();
  return { total: paths.length, sessions, unattributed: unattributed.slice(0, CHECKOUT_PATHS_MAX), unattributed_more: Math.max(0, unattributed.length - CHECKOUT_PATHS_MAX) };
}

/** How long one report pass may work on attribution across every checkout. Only the time it held the daemon's event loop counts (attributeYielding). */
export const REPORT_BUDGET_MS = 1_000;

/** Dirty paths looked at between two turns of the loop, for the oldest of them. */
const SINCE_BATCH = 64;

/** Attribution that gives the loop back as it goes, whole or cut short once it has read for `budgetMs`. With no budget it reads nothing. */
export async function attributeInSlices(root: string, paths: string[], now: number, budgetMs = Infinity): Promise<Attribution> {
  if (budgetMs <= 0) return { owners: new Map(), sessions: [], unproven: new Map(), scanned: 0, tookMs: 0, partial: true };
  let since = attributionSince(root, paths.slice(0, SINCE_BATCH), now);
  for (let i = SINCE_BATCH; i < paths.length; i += SINCE_BATCH) {
    await yieldToLoop();
    since = Math.min(since, attributionSince(root, paths.slice(i, i + SINCE_BATCH), now));
  }
  return attributeYielding(root, paths, { since, now, ...(budgetMs === Infinity ? {} : { budgetMs }) });
}

/** One checkout's report and the attribution it was read with (the filing names the writer from it). */
export async function checkoutReport(root: string, ids: { repository: string; deviceId: string }, level: CheckoutLevel, now = Date.now(), grouped?: Grouped, budgetMs?: number): Promise<{ report: CheckoutReport; attribution: Attribution | null; grouped: Grouped | undefined }> {
  const branch = await gitTry(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const head = await gitTry(root, ["rev-parse", "HEAD"]);
  let upstream: string | null = null;
  try { upstream = await upstreamRef(root); } catch {}
  const counts = upstream && head ? await gitTry(root, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`]) : null;
  const [ahead, behind] = counts ? counts.split(/\s+/) : [];
  const common = await gitTry(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  let fetched_at: number | null = null;
  try { if (common) fetched_at = Math.round(fs.statSync(path.join(common, "FETCH_HEAD")).mtimeMs); } catch {}
  const paths = await dirtyPaths(root);
  const sig = checkoutHash(paths);
  const reuse = grouped && grouped.sig === sig && now - grouped.at < REGROUP_MS ? grouped : null;
  const attribution = paths.length && !reuse
    ? await attributeInSlices(root, paths, now, budgetMs)
    : null;
  // Read only in part: no owner it names can be trusted yet (a later write may sit unread), so none is named.
  const uncommitted = reuse?.uncommitted
    ?? (attribution?.partial ? { ...groupUncommitted(paths, { owners: new Map() }, now), attributing: true as const } : attribution ? groupUncommitted(paths, attribution, now) : { total: 0, sessions: [], unattributed: [], unattributed_more: 0 });
  return {
    report: {
      repository: ids.repository.toLowerCase(),
      device_id: ids.deviceId,
      path: root,
      branch: branch || null,
      upstream,
      head_sha: head || null,
      ahead: num(ahead),
      behind: num(behind),
      fetched_at,
      uncommitted,
      level,
    },
    attribution,
    grouped: reuse ?? (attribution?.partial ? undefined : { sig, at: now, uncommitted }),
  };
}

/** The conflicting files by who should hear of them: each session that last wrote some (by conversation), and the rest. */
export function conflictGroups(files: string[], attribution: Pick<Attribution, "owners"> | null): { writers: Map<string, string[]>; nobody: string[] } {
  const writers = new Map<string, string[]>();
  const nobody: string[] = [];
  for (const f of files) {
    const conversation = attribution?.owners.get(f)?.conversationId;
    if (!conversation) { nobody.push(f); continue; }
    const list = writers.get(conversation) ?? [];
    list.push(f);
    writers.set(conversation, list);
  }
  return { writers, nobody };
}

/** Where an ask's full file list goes: on this machine, named by the checkout and who it is for. */
export function listFile(r: Pick<CheckoutReport, "device_id" | "path">, who: string, dir = path.join(os.tmpdir(), "codecast-level")): string {
  return path.join(dir, `${path.basename(r.path)}-${checkoutHash([r.device_id, r.path])}-${who.replace(/[^\w-]/g, "")}.txt`);
}

/** The longest a reader waits between failed sends: a send that keeps failing is still tried hourly while the episode lasts. */
export const LEVEL_SEND_BACKOFF_MAX_MS = 60 * 60_000;

/**
 * How long a level may stay held before an agent is started to clear it. The writers hear first (LEVEL_STUCK_FILE_MS),
 * but they are often finished sessions, and the finding for the rest reached nobody: one held file kept a checkout
 * 723 commits behind for 16 days (ct-110113).
 */
export const LEVEL_OWNER_MS = 60 * 60_000;

/** The attempts key for the clearing agent's start. */
const OWNER = "owner";
/** Marks an episode that has logged finding no session to nest the clearing agent under. */
const OWNER_NOBODY = "owner:nobody";

/** The brief of the agent started in the checkout to clear the held files. */
export function ownerBrief(root: string, upstream: string | null, files: string[], list: string): string {
  const main = upstream ?? "origin/main";
  return [
    `The shared checkout ${root} has stopped moving onto ${main}: ${files.length === 1 ? "one file holds" : `${files.length} files hold`} uncommitted edits that do not merge with ${main}'s newer version (all listed in ${list}). Every session working there reads old code until it moves. Get it level without losing anyone's work.`,
    `Other sessions work in this checkout, so never move it: no git switch, checkout, stash, reset, commit or add there. HEAD, the index and every unlisted file stay as they are.`,
    `For each listed file: if its edit is already on ${main} (a copy of work that shipped), take ${main}'s version. If the session that wrote it is still working (cast blame names it), ask it to settle its file with cast send and leave the file to it. Otherwise save the edit first, then take ${main}'s version. Save it as a patch: \`git -C ${root} diff HEAD -- <file> > "$(git -C ${root} rev-parse --path-format=absolute --git-common-dir)/codecast/saved/<file with / as ->.patch"\` (make the folder first). Take ${main}'s version by writing its content over the file: \`git -C ${root} show ${main}:<file> > ${root}/<file>\`.`,
    `Then run \`cast land level --checkout ${root}\` until it says Levelled. Never overwrite an edit you have not saved. Finish with one line per file: what you did and where any saved edit is.`,
    `You are a worker: your result goes to the session that started you, never to a person. However this ends (levelled, nothing left to do, or stopped by something only a person can settle), your last step is \`cast state --status done "<where the checkout stands>"\`, with anything still needed named in that line and in your final reply.`,
  ].join("\n\n");
}

/**
 * Whether a held level still needs its clearing agent, read again just before the agent starts: the stuck state comes
 * from the sweep's level, and the report pass reads transcripts in between, so by the start another level or a writer
 * may have cleared it (3 of 4 clearing agents on one checkout found nothing to do, ct-112030). A fresh fetch and a dry
 * level (levelOne): the files that still conflict, or why no agent should start.
 */
export type Recheck = { held: string[] } | { why: string };

export async function recheckHeld(root: string): Promise<Recheck> {
  const o = await levelOne(root, Date.now(), { dryRun: true });
  if ("skipped" in o) {
    return { why: o.skipped === "level" ? "it is level with its upstream now" : `the level does not run there now (${o.skipped})` };
  }
  if (o.result.ok) return { why: `it now levels onto ${o.result.to.slice(0, 9)} cleanly, so the next sweep moves it` };
  if (!o.result.conflicts.length) return { why: o.result.reason ?? "the level refuses for a reason no file holds" };
  return { held: o.result.conflicts };
}

/** The standing session a clearing agent works for: who it nests under, and the role whose session that is. */
export type StandingParent = { session: string; role: string };

/**
 * The standing session of the role that owns a checkout's upkeep, in the workspace the checkout's folder belongs to
 * (directoryWorkspace, as session start reads it). Clearing a checkout belongs to no project or plan, and the org's
 * rule gives such work to the whole-workspace role (ownerOf: the Head of People while it names no scope). A role's
 * standing session stays listed, so a worker under it never stands as its own inbox row, and its settle wakes that
 * session. Null when the workspace has no such role, it has no standing session, or another person hosts it.
 */
export async function standingParentFor(post: Post, root: string): Promise<StandingParent | null> {
  const at = await directoryWorkspace({ post, session: undefined, cwd: root, active: async () => ({ kind: "personal" }), location: () => checkoutLocation(root) });
  const org = await post("/cli/org/roles", at.ws.kind === "team" ? { team_id: at.ws.teamId } : {});
  type Seat = LeadRole & { handle?: string; host_user_id?: string; standing?: { conversation_id?: string } | null };
  const roles: Seat[] = Array.isArray(org?.roles) ? org.roles : [];
  const me = Array.isArray(org?.people) ? org.people.find((p: { is_me?: boolean }) => p?.is_me)?.user_id : undefined;
  const owner = ownerOf({}, roles);
  const candidates = owner.kind === "owner" ? [owner.role] : owner.kind === "watchers" ? owner.roles : [];
  // A worker nests only under a session of the person whose machine starts it (spawn.ts resolveSpawnParent), and a
  // standing session is usually its role's host's (startClearer falls back when a seat adopted someone else's).
  const seat = candidates.find((r) => typeof r.standing?.conversation_id === "string" && !!me && String(r.host_user_id ?? "") === String(me));
  return seat ? { session: seat.standing!.conversation_id!, role: `@${seat.handle ?? "role"}` } : null;
}

/**
 * Clear a level held past LEVEL_OWNER_MS: start one agent in the checkout, briefed (ownerBrief) to save every held edit
 * as a patch and take main's version, leaving a still-working writer's file to it, and to pin itself done however it
 * ends. Nothing is lost, so no person is asked. The agent is a worker of the standing session that owns the
 * checkout's upkeep (standingParentFor), so its result reaches a session that stays, never a person's inbox. With no
 * such session, or when the server refuses it, it nests under a session that wrote a held file, newest first, else one
 * with work in the checkout, else the newest that worked there at all (newestSessionOnMachine). It always starts stashed:
 * a finished writer ages out of the inbox, and a worker whose parent is not listed stands as its own row (ct-112030).
 * A checkout left behind by sessions long gone is the one most in need of clearing, so it is never skipped for want of
 * a writer. Returns the agent's session and who it works for, or null when there is no session to nest it under.
 */
export async function startClearer(post: Post, report: CheckoutReport, level: Extract<CheckoutLevel, { state: "stuck" }>, attribution: Pick<Attribution, "owners">, opts: { dir?: string; newestSession?: (root: string) => string | null; standingParent?: (root: string) => Promise<StandingParent | null> } = {}): Promise<{ agent: string | null; parent: string } | null> {
  const standing = await (opts.standingParent ?? ((root: string) => standingParentFor(post, root)))(report.path).catch(() => null);
  const writers = level.files.map((f) => attribution.owners.get(f)).filter((w): w is NonNullable<typeof w> => !!w).sort((a, b) => b.lastActivity - a.lastActivity);
  // The server's own id where it is known: a session id the server never recorded resolves to nothing there.
  const parents = [...new Set([
    standing?.session,
    ...writers.map((w) => w.conversationId ?? w.sessionId),
    ...report.uncommitted.sessions.map((s) => s.conversation_id ?? s.session_id),
    (opts.newestSession ?? newestSessionOnMachine)(report.path),
  ].filter((s): s is string => !!s))];
  if (!parents.length) return null;
  const list = listFile(report, OWNER, opts.dir);
  fs.mkdirSync(path.dirname(list), { recursive: true });
  fs.writeFileSync(list, `${level.files.join("\n")}\n`);
  const repo = report.repository.split("/").pop() ?? report.repository;
  const spawn = (parentSession: string) => post("/cli/spawn", {
    prompt: ownerBrief(report.path, report.upstream, level.files, list),
    project_path: report.path,
    git_root: report.path,
    title: `Clear the ${level.files.length === 1 ? "file" : "files"} holding ${repo} behind main`,
    parent_session: parentSession,
    stashed: true,
    device: report.device_id,
  });
  const agentOf = (result: any) => typeof result?.short_id === "string" ? result.short_id : typeof result?.conversation_id === "string" ? result.conversation_id : null;
  // The server refuses a parent it does not find among this person's sessions (spawn.ts resolveSpawnParent): a standing
  // session another account runs, or a writer that never synced. The next one is tried; any other failure is thrown,
  // since that start may have gone through.
  let refused: unknown;
  for (const parent of parents) {
    try {
      return { agent: agentOf(await spawn(parent)), parent: standing?.session === parent ? standing.role : parent };
    } catch (err) {
      if (!String((err as Error)?.message ?? err).includes("not found among your sessions")) throw err;
      refused = err;
    }
  }
  throw refused;
}

/**
 * The newest session this machine's daemon syncs that worked in `root`: its folder, a folder under it or one of its
 * worktrees (`.codecast/worktrees/...`). A session elsewhere on the machine is never picked, since the clearing agent
 * reports to it. A project dir's name only narrows the candidates: it maps `/` and `-` alike, so `~/code/sit-data`
 * shares `~/code/sit`'s prefix; each is confirmed by the folder its transcript records.
 */
export function newestSessionOnMachine(root: string): string | null {
  const name = claudeProjectDirName(root);
  const candidates = Object.entries(getAllSyncRecords())
    .filter(([file, record]) => {
      if (!record.conversationId || file.includes(`${path.sep}subagents${path.sep}`)) return false;
      const dir = path.basename(path.dirname(file));
      return dir === name || dir.startsWith(`${name}-`);
    })
    .sort(([, a], [, b]) => b.lastSyncedAt - a.lastSyncedAt);
  for (const [file, record] of candidates) {
    const cwd = transcriptCwd(file);
    if (cwd && (samePath(cwd, root) || relIn(root, cwd) !== null)) return record.conversationId!;
  }
  return null;
}

/** The folder a transcript records its session working in: the first line in its head that carries a `cwd`. */
function transcriptCwd(file: string): string | null {
  let head = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(256 * 1024);
      head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf-8");
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  for (const line of head.split("\n")) {
    if (!line.includes('"cwd"')) continue;
    try { const cwd = JSON.parse(line)?.cwd; if (typeof cwd === "string" && cwd) return cwd; } catch { /* a line cut at the head's end */ }
  }
  return null;
}

function samePath(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

/** After the n-th failed send to one reader, the wait before the next: 1, 2, 4 ... minutes, at most LEVEL_SEND_BACKOFF_MAX_MS. */
export const levelSendBackoffMs = (n: number) => Math.min(60_000 * 2 ** (n - 1), LEVEL_SEND_BACKOFF_MAX_MS);

/** Who a told entry reached: its conversation, or "" for the finding. */
const readerOf = (t: CheckoutTold) => (t.to === "session" ? t.conversation_id : "");

/** What the checkout is held at: the level's base (HEAD) and the upstream commit it could not reach. */
export type Held = { gitDir: string; from: string; to: string };

/**
 * Ask everyone a stuck level has not yet told of a file it holds now: each session about the conflicting files it last
 * wrote (of `due`, those past their grace), as a machine wake, and one finding for the files no session wrote. A
 * reader told of every file it holds (`toldAbout`; one in `level.told` with no list was told of all) hears nothing
 * again. Each ask's full list is written to a file it names, and each file's three-way merge under the checkout's
 * merge directory. Each ask carries levelAskClientId,
 * which the pipeline page's ask shares, so a writer the page told already is answered with that ask, not a second.
 * A send that failed comes back in `failed` (by conversation, "" for the finding) and is asked again on a later
 * pass with the same client id; a writer the server will never deliver to (a teammate's session) comes back in
 * `unreachable`, to be skipped for the rest of the episode. Readers in `skip` (given up, or waiting out a backoff after a
 * failed send) are not asked this pass.
 */
export async function tellWriters(deps: { post: Post; sendBrief: SendBrief }, report: CheckoutReport, level: Extract<CheckoutLevel, { state: "stuck" }>, attribution: Pick<Attribution, "owners"> | null, held: Held, opts: { teamId?: string | null; host?: string; now?: number; dir?: string; skip?: string[]; due?: string[]; toldAbout?: Record<string, string[]> } = {}): Promise<{ told: CheckoutTold[]; toldFiles: Record<string, string[]>; unreachable: string[]; failed: Array<{ who: string; why: string }> }> {
  const at = opts.now ?? Date.now();
  const host = opts.host ?? os.hostname();
  const due = opts.due ?? level.files;
  const { writers, nobody } = conflictGroups(due, attribution);
  // The brief counts the other sessions' files among those asked about, never a file still inside its grace.
  const asked = { ...level, files: due };
  const skip = new Set(opts.skip ?? []);
  const toldOfAll = new Set(level.told.map(readerOf));
  const isNews = (who: string, mine: string[]) => {
    const known = opts.toldAbout?.[who] ?? (toldOfAll.has(who) ? mine : []);
    return mine.some((f) => !known.includes(f));
  };
  const toldFiles: Record<string, string[]> = {};
  const told: CheckoutTold[] = [];
  const unreachable: string[] = [];
  const failed: Array<{ who: string; why: string }> = [];
  const brief = async (who: string, mine: string[], whose: "session" | "nobody") => {
    const list = listFile(report, who, opts.dir);
    fs.mkdirSync(path.dirname(list), { recursive: true });
    fs.writeFileSync(list, `${mine.join("\n")}\n`);
    return heldBrief({ root: report.path, gitDir: held.gitDir, upstream: report.upstream, behind: report.behind, level: asked, mine, from: held.from, to: held.to, list, host, whose });
  };
  for (const [conversation, mine] of writers) {
    if (skip.has(conversation) || !isNews(conversation, mine)) continue;
    const { title, body } = await brief(conversation, mine, "session");
    const message = formatSessionMessage("codecast", `${title}\n\n${body}`, { name: "level sweep" });
    // The files asked about are in the id: an ask about a file the writer was not yet told of is a new one.
    const clientId = levelAskClientId({ device_id: report.device_id, path: report.path, files: due, since: level.since, conversation });
    const outcome = await deps.sendBrief(conversation, message, clientId).catch(() => "failed" as const);
    if (outcome === "sent") {
      told.push({ at, files: mine.length, to: "session", conversation_id: conversation });
      toldFiles[conversation] = mine;
    }
    else if (outcome === "unreachable") unreachable.push(conversation);
    else failed.push({ who: conversation, why: "the send failed" });
  }
  if (nobody.length && !skip.has("") && isNews("", nobody)) {
    const { title, body } = await brief("nobody", nobody, "nobody");
    try {
      await deps.post("/cli/signal/add", {
        source: "level",
        kind: "bug",
        fingerprint: `level:${report.device_id}:${report.path}:${checkoutHash(nobody)}`,
        title,
        detail_md: body,
        subject: `level:${report.repository}`,
        project_path: report.path,
        ...(opts.teamId ? { team_id: opts.teamId } : {}),
      });
      told.push({ at, files: nobody.length, to: "finding" });
      toldFiles[""] = nobody;
    } catch (e) {
      failed.push({ who: "", why: String((e as Error)?.message ?? e) });
    }
  }
  return { told, toldFiles, unreachable, failed };
}

/**
 * After a sweep: each root's level state moved on, a stuck episode past LEVEL_STUCK_FILE_MS filed once, and every
 * checkout whose report changed sent (checkouts.report). Roots no longer on disk are reported gone.
 */
export async function reportCheckouts(outcomes: LevelSweepOutcome[], deps: { post: Post; sendBrief: SendBrief; deviceId: string; repositoryOf: (root: string) => string | null; now?: number; log?: (line: string) => void; stateFile?: string; host?: string; budgetMs?: number; askDir?: string; newestSession?: (root: string) => string | null; standingParent?: (root: string) => Promise<StandingParent | null>; recheck?: (root: string) => Promise<Recheck> }): Promise<{ sent: number; filed: number }> {
  const now = deps.now ?? Date.now();
  let left = deps.budgetMs ?? REPORT_BUDGET_MS;
  const spend = (a: Attribution | null) => { left = Math.max(0, left - (a?.tookMs ?? 0)); return a; };
  const log = deps.log ?? (() => {});
  const state = loadCheckoutState(deps.stateFile);
  const reports: CheckoutReport[] = [];
  let filed = 0;
  // The default server is told only about the folders its own rules give it (servers/boot.ts); everything on a single-server machine.
  const { defaultFolders } = await import("../servers/boot.js");
  // The checkout grouped longest ago first (never, or cut short, before all): one whose files change every minute would
  // otherwise spend each pass's budget ahead of the rest.
  const groupedAt = (o: LevelSweepOutcome) => state.roots[o.root]?.grouped?.at ?? 0;
  for (const o of [...defaultFolders(outcomes)].sort((a, b) => groupedAt(a) - groupedAt(b))) {
    const repository = deps.repositoryOf(o.root);
    if (!repository) continue;
    await yieldToLoop();
    const prev = state.roots[o.root] ?? {};
    const next = nextLevel(prev, o, now);
    const read = await checkoutReport(o.root, { repository, deviceId: deps.deviceId }, next.level, now, prev.grouped, left);
    spend(read.attribution);
    let report = read.report;
    next.state.grouped = read.grouped;
    const level = report.level;
    // Held: HEAD is still where the level started. A level that raced a writer moved it, and briefed that writer itself.
    // Each file's grace runs from when it was first seen conflicting, so a file that joins a long hold waits its own.
    const seenAt = next.state.stuck?.seen ?? {};
    const due = level.state === "stuck" ? level.files.filter((f) => now - (seenAt[f] ?? level.since) >= LEVEL_STUCK_FILE_MS) : [];
    if (level.state === "stuck" && due.length && "result" in o && report.head_sha === o.result.from) {
      try {
        const attribution = read.attribution ?? spend(await attributeInSlices(o.root, level.files, now, left))!;
        // Who to ask is each file's last writer: until every transcript is read, ask nobody (a later pass will).
        if (attribution.partial) throw new DeferFiling();
        const episode = next.state.stuck!;
        // A reader whose last send failed waits out its backoff; one the server refused for good is not asked again.
        const attempts = { ...(episode.attempts ?? {}) };
        const waiting = Object.keys(attempts).filter((k) => now < (attempts[k]?.next ?? 0));
        const { told, toldFiles, unreachable, failed } = await tellWriters(deps, report, level, attribution, { gitDir: o.gitDir, from: o.result.from, to: o.result.to }, { host: deps.host, now, dir: deps.askDir, skip: [...(episode.unreachable ?? []), ...waiting], due, toldAbout: episode.toldFiles });
        const retries = failed.map((f) => {
          const n = (attempts[f.who]?.n ?? 0) + 1;
          const wait = levelSendBackoffMs(n);
          attempts[f.who] = { n, next: now + wait };
          return { ...f, wait };
        });
        // A reader told again keeps one entry, its newest; what it has been told of grows.
        const retold = new Set(told.map(readerOf));
        const all = [...level.told.filter((t) => !retold.has(readerOf(t))), ...told];
        const knows = { ...(episode.toldFiles ?? {}) };
        for (const [who, files] of Object.entries(toldFiles)) knows[who] = [...new Set([...(knows[who] ?? []), ...files])];
        next.state.stuck = { ...episode, told: all, toldFiles: knows, filed: undefined, attempts, unreachable: [...(episode.unreachable ?? []), ...unreachable] };
        report = { ...report, level: { ...level, told: all } };
        filed += told.length;
        const who = (c: string) => c || "the finding";
        const said = [
          ...(told.length ? [`asked ${told.map((t) => (t.to === "session" ? `${t.conversation_id} about ${t.files}` : `a finding about ${t.files}`)).join(", ")}`] : []),
          ...unreachable.map((c) => `${c} is a teammate's session, not told`),
          ...retries.map((f) => `could not reach ${who(f.who)} (${f.why}); trying again in ${Math.round(f.wait / 60_000)}m`),
        ];
        if (said.length) log(`[LEVEL] ${o.root}: stuck since ${new Date(level.since).toISOString()} on ${level.files.length} file(s); ${said.join("; ")}`);
      } catch (e) {
        if (!(e instanceof DeferFiling)) log(`[LEVEL] ${o.root}: could not file the stuck level: ${(e as Error)?.message ?? e}`);
      }
    }
    // Held past LEVEL_OWNER_MS: an agent is started to clear it, once an episode.
    const held = next.state.stuck;
    if (level.state === "stuck" && held && !held.owner && now - level.since >= LEVEL_OWNER_MS && "result" in o && report.head_sha === o.result.from && now >= (held.attempts?.[OWNER]?.next ?? 0)) {
      try {
        // A partial read still names a session to nest under, so a checkout whose transcripts never finish reading (one
        // stuck for weeks) is not skipped for it: the agent saves every held edit, whoever wrote it.
        // It happens once an episode, so it reads for a full budget however little of the pass's is left.
        const attribution = read.attribution && !read.attribution.partial ? read.attribution : await attributeInSlices(o.root, level.files, now, REPORT_BUDGET_MS);
        // The last read before the start: the sweep's check is a pass old, and the attribution above can take minutes.
        const recheck = await (deps.recheck ?? recheckHeld)(o.root);
        const started = "held" in recheck
          ? await startClearer(deps.post, report, { ...level, files: recheck.held }, attribution, { dir: deps.askDir, newestSession: deps.newestSession, standingParent: deps.standingParent })
          : undefined;
        if (!("held" in recheck)) {
          // Cleared, or no longer a level an agent can clear: the next sweep ends the episode. Should it not, look again
          // later, never every pass.
          const n = (held.attempts?.[OWNER]?.n ?? 0) + 1;
          next.state.stuck = { ...held, attempts: { ...(held.attempts ?? {}), [OWNER]: { n, next: now + levelSendBackoffMs(n) } } };
          log(`[LEVEL] ${o.root}: stuck since ${new Date(level.since).toISOString()}, but ${recheck.why} when its clearing agent was due; started none`);
        } else if (started) {
          next.state.stuck = { ...held, owner: { at: now, agent: started.agent } };
          log(`[LEVEL] ${o.root}: stuck since ${new Date(level.since).toISOString()} on ${recheck.held.length} file(s); started an agent to clear it${started.agent ? ` (${started.agent})` : ""}, a worker of ${started.parent}`);
        } else {
          // No session on this machine worked in it yet: look again later, not every pass (each look reads transcripts).
          // Said once an episode, under its own key: the owner's backoff count also counts failed starts.
          const n = (held.attempts?.[OWNER]?.n ?? 0) + 1;
          if (!held.attempts?.[OWNER_NOBODY]) log(`[LEVEL] ${o.root}: stuck since ${new Date(level.since).toISOString()}; no session on this machine worked in it to start a clearing agent under`);
          next.state.stuck = { ...held, attempts: { ...(held.attempts ?? {}), [OWNER]: { n, next: now + levelSendBackoffMs(n) }, [OWNER_NOBODY]: { n: 1, next: 0 } } };
        }
      } catch (e) {
        const n = (held.attempts?.[OWNER]?.n ?? 0) + 1;
        next.state.stuck = { ...held, attempts: { ...(held.attempts ?? {}), [OWNER]: { n, next: now + levelSendBackoffMs(n) } } };
        log(`[LEVEL] ${o.root}: could not start an agent to clear it: ${(e as Error)?.message ?? e}`);
      }
    }
    const hash = checkoutHash(report);
    state.roots[o.root] = { ...next.state, hash: next.state.hash };
    if (hash !== prev.hash) {
      reports.push(report);
      state.roots[o.root].hash = hash;
    }
  }
  const gone = Object.keys(state.roots).filter((root) => !fs.existsSync(root));
  let sent = 0;
  if (reports.length || gone.length) {
    try {
      await deps.post("/cli/checkouts/report", { device_id: deps.deviceId, reports, gone });
      sent = reports.length;
      for (const root of gone) delete state.roots[root];
    } catch (e) {
      // Unsent: forget the hashes so the next pass sends them again.
      for (const r of reports) if (state.roots[r.path]) state.roots[r.path].hash = undefined;
      log(`[LEVEL] checkout report failed: ${(e as Error)?.message ?? e}`);
    }
  }
  saveCheckoutState(state, deps.stateFile);
  return { sent, filed };
}
