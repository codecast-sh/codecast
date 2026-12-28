/**
 * What this machine's checkouts look like to the rest of the team
 * (contracts/checkouts.ts, ct-98780): each root the level sweep visits, where
 * it stands against origin's default branch, the uncommitted work in it by the
 * session that wrote it (attribute.ts, as `cast ship checkout` reads it), and
 * the sweep's state on it. Reported when that changes, never every minute.
 *
 * A file that has held a level for LEVEL_STUCK_FILE_MS is settled without a
 * model where nobody is there to settle it: its writer finished, or no session
 * wrote it, so the edit is set aside and the checkout moves on (setAside.ts).
 * A writer still around is asked to merge its own files, once per file, as a
 * machine wake with the brief and merge files of levelConflicts.ts; its edit is
 * set aside too if the file is still unmerged LEVEL_IDLE_WRITER_MS after the
 * ask, whether the writer stayed or stopped, and never sooner. A hold none of this settles gets one finding (LEVEL_UNSETTLED_MS).
 * The episode, who it has told and who could never be told are kept on disk, so
 * a daemon restart neither forgets nor asks again.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatSessionMessage } from "@codecast/shared/contracts";
import {
  CHECKOUT_IDLE_MS, CHECKOUT_PATHS_MAX, CHECKOUT_SESSIONS_MAX, checkoutHash, levelAskClientId, LEVEL_FORBID, LEVEL_STUCK_FILE_MS, LEVEL_TOLD_PATHS_MAX,
  toldOf, type CheckoutLevel, type CheckoutReport, type CheckoutSession, type CheckoutTold,
} from "@codecast/shared/contracts/checkouts";
import { defaultConfigDir } from "../config/configDir.js";
import { gitTry } from "../wipSnapshot.js";
import { attributeYielding, isMidTurn, yieldToLoop, type Attribution } from "./attribute.js";
import { briefRacedStale, heldBrief, type SendBrief } from "./levelConflicts.js";
import { isTransientSkip, levelOne, type LevelSweepOutcome } from "./levelSweep.js";
import { dropAside, saveAside, tellResumed, type Aside } from "./setAside.js";
import { attributionSince, upstreamRef } from "./shipCheckout.js";
import { TEMP_FILE_MODE, sweptTempDir } from "../tempFiles.js";

type Post = (urlPath: string, body: Record<string, unknown>) => Promise<any>;

/** Nothing more to do for a stuck level this pass. */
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
  /** When each writer was first asked about each file (askKey): how long it has had to merge it. */
  askedAt?: Record<string, number>;
  /** How many times files left the hold while others kept it (CheckoutLevel `left`). */
  left?: number };

/** The last grouping of a root's uncommitted paths, kept while the same paths stay dirty (attribution reads every transcript). */
type Grouped = { sig: string; at: number; uncommitted: CheckoutReport["uncommitted"] };
/** `asides`: edits set aside here whose reader has not heard yet; they outlive the episode. */
type RootState = { levelled_at?: number; stuck?: Episode; hash?: string; grouped?: Grouped; asides?: Aside[] };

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
  // A file that left the hold is news if it comes back: its writer is asked again and gets its hour from that ask, and
  // `left` makes that ask a new one to the server, though its files are the ones an earlier ask named.
  const forget = (e: Episode): Partial<Episode> => {
    if (e.files.every((f) => files.includes(f))) return {};
    return {
      left: (e.left ?? 0) + 1,
      ...(e.toldFiles ? { toldFiles: Object.fromEntries(Object.entries(e.toldFiles).map(([who, told]) => [who, told.filter((f) => files.includes(f))])) } : {}),
      ...(e.askedAt ? { askedAt: Object.fromEntries(Object.entries(e.askedAt).filter(([k]) => files.includes(k.slice(k.indexOf("\n") + 1)))) } : {}),
    };
  };
  const stuck: Episode = prior && !files.length && prior.files.length ? { ...prior, reason }
    : prior && (prior.key === key || files.some((f) => prior.files.includes(f))) ? { ...prior, ...forget(prior), key, files, reason, seen: seen(files) }
    : { key, files, reason, since: now, told: [], seen: Object.fromEntries(files.map((f) => [f, now])) };
  return { level: { state: "stuck", files: stuck.files, reason, since: stuck.since, told: toldOf(stuck), ...(stuck.left ? { left: stuck.left } : {}) }, state: { ...prev, stuck } };
}

const num = (s: string | null | undefined) => (s && /^\d+$/.test(s.trim()) ? Number(s.trim()) : null);

/** The uncommitted paths, repo-relative (renames by their new name). A report: the checkout's index stays as it is. */
export async function dirtyPaths(root: string): Promise<string[]> {
  const out = (await gitTry(root, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal"])) ?? "";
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
export async function checkoutReport(root: string, ids: { repository: string; deviceId: string }, level: CheckoutLevel, now = Date.now(), grouped?: Grouped, budgetMs?: number, attribute = attributeInSlices): Promise<{ report: CheckoutReport; attribution: Attribution | null; grouped: Grouped | undefined }> {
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
    ? await attribute(root, paths, now, budgetMs)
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
export function listFile(r: Pick<CheckoutReport, "device_id" | "path">, who: string, dir = sweptTempDir("level")): string {
  return path.join(dir, `${path.basename(r.path)}-${checkoutHash([r.device_id, r.path])}-${who.replace(/[^\w-]/g, "")}.txt`);
}

/** The longest a reader waits between failed sends: a send that keeps failing is still tried hourly while the episode lasts. */
export const LEVEL_SEND_BACKOFF_MAX_MS = 60 * 60_000;

/** How long a writer has, from the ask, to merge a file before the edit is set aside. */
export const LEVEL_IDLE_WRITER_MS = 60 * 60_000;

/** How long a file may hold a level before a finding says so, whatever kept it from being settled: nothing holds in silence. */
export const LEVEL_UNSETTLED_MS = 4 * 60 * 60_000;

/** The attempts keys for setting the held edits aside, and for the unsettled hold's finding. */
const ASIDE = "aside";
const UNSETTLED = "unsettled";

const askKey = (conversation: string, file: string) => `${conversation}\n${file}`;

/**
 * Each held file by what it waits for: `ask`, its writer is around to merge it; `aside`, nobody is, so the edit can be
 * set aside; neither while it is inside its grace, being written, or its writer is in the middle of a turn. `heldFor`
 * and `quietFor` are how long the file has conflicted and how long since it was last written; `askedFor` how long its
 * writer has known of it, null when it was never told. A writer that was asked has its hour from the ask, also when it
 * goes quiet before then, since the ask says so. One who is around keeps its edit until it has been asked, so one that
 * cannot be asked (a teammate's session) keeps it until it finishes.
 */
export function settleBy(files: string[], attribution: Pick<Attribution, "owners">, times: { now: number; heldFor: (f: string) => number; quietFor: (f: string) => number; askedFor: (f: string) => number | null }): { ask: string[]; aside: string[] } {
  const ask: string[] = [];
  const aside: string[] = [];
  for (const f of files) {
    if (times.heldFor(f) < LEVEL_STUCK_FILE_MS) continue;
    const writer = attribution.owners.get(f);
    const around = !!writer && (isMidTurn(writer) || times.now - writer.lastActivity < CHECKOUT_IDLE_MS);
    const asked = times.askedFor(f);
    if (!around) {
      if ((asked === null || asked >= LEVEL_IDLE_WRITER_MS) && times.quietFor(f) >= LEVEL_STUCK_FILE_MS) aside.push(f);
      continue;
    }
    ask.push(f);
    if (!isMidTurn(writer) && (asked ?? 0) >= LEVEL_IDLE_WRITER_MS && times.quietFor(f) >= LEVEL_IDLE_WRITER_MS) aside.push(f);
  }
  return { ask, aside };
}

/** How long since `f` was last written; a file deleted here has been quiet for good. */
function quietFor(root: string, f: string, now: number): number {
  try { return now - fs.lstatSync(path.join(root, f)).mtimeMs; } catch { return Infinity; }
}

/**
 * Set `files` aside and level the checkout past them. The level fetches and reads everything again, so one that no
 * longer needs it, or that now meets another conflict, moves nothing here and the save is dropped. Returns the edits
 * by who should hear of them, or why nothing was set aside. `record` keeps them on disk before anything moves, marked
 * pending, so a daemon stopped partway still knows whose edits the ref holds (setAside.ts confirmAside).
 */
export async function setAside(root: string, files: string[], attribution: Pick<Attribution, "owners">, sendBrief: SendBrief, now: number, record: (asides: Aside[]) => void = () => {}): Promise<{ asides: Aside[]; ref: string; to: string; note: string | null } | { why: string }> {
  const { ref, blobs } = await saveAside(root, files, now);
  const byWriter = (held: string[]): Aside[] => {
    const by = new Map<string | null, Aside>();
    for (const f of held) {
      const writer = attribution.owners.get(f);
      const conversation = writer?.conversationId ?? null;
      const around = !!writer && now - writer.lastActivity < CHECKOUT_IDLE_MS;
      const a = by.get(conversation) ?? { ref, files: [], at: now, conversation, transcript: conversation && !around ? writer!.transcript || null : null };
      a.files.push(f);
      by.set(conversation, a);
    }
    return [...by.values()];
  };
  record(byWriter(files).map((a) => ({ ...a, pending: true })));
  const o = await levelOne(root, now, { saved: blobs });
  const moved = !("skipped" in o) && (o.result.ok || (await gitTry(root, ["rev-parse", "HEAD"])) === o.result.to);
  if ("skipped" in o || !moved) {
    await dropAside(root, ref);
    return { why: "skipped" in o ? o.skipped : o.result.reason ?? "refused" };
  }
  // A file written again while the level ran kept that edit, so it was not set aside: its writer is briefed as for any race.
  const note = await briefRacedStale(root, o.gitDir, o.result, { send: sendBrief }).catch(() => null);
  const kept = new Set(o.result.conflicts);
  const asides = byWriter(o.result.written.concat(o.result.deleted).filter((f) => blobs.has(f) && !kept.has(f)));
  if (!asides.length) await dropAside(root, ref);
  return { asides, ref, to: o.result.to, note };
}

/** After the n-th failed send to one reader, the wait before the next: 1, 2, 4 ... minutes, at most LEVEL_SEND_BACKOFF_MAX_MS. */
export const levelSendBackoffMs = (n: number) => Math.min(60_000 * 2 ** (n - 1), LEVEL_SEND_BACKOFF_MAX_MS);

/** Who a told entry reached: its conversation, or "" for the finding. */
const readerOf = (t: CheckoutTold) => (t.to === "session" ? t.conversation_id : "");

/** The finding for files that have held a checkout past LEVEL_UNSETTLED_MS. */
function unsettledWords(r: Pick<CheckoutReport, "path" | "upstream" | "behind">, files: string[], host: string): { title: string; body: string } {
  const main = r.upstream ?? "origin/main";
  const n = files.length;
  return {
    title: `${path.basename(r.path)} on ${host}: ${n} file${n === 1 ? "" : "s"} still hold${n === 1 ? "s" : ""} the checkout behind ${main}`,
    body: [
      `The shared checkout ${r.path} has not followed ${main} for over ${LEVEL_UNSETTLED_MS / 3_600_000} hours${r.behind ? ` (${r.behind} commit${r.behind === 1 ? "" : "s"} behind)` : ""}. ${n === 1 ? "This file conflicts" : "These files conflict"} with it, and the level sweep could not settle ${n === 1 ? "it" : "them"}:`,
      ...files.slice(0, LEVEL_TOLD_PATHS_MAX).map((f) => `  ${f}`),
      ...(n > LEVEL_TOLD_PATHS_MAX ? [`  +${n - LEVEL_TOLD_PATHS_MAX} more`] : []),
      "The sweep leaves a file alone while something keeps writing it, while its writer is still at work, until it has read which session wrote it, or when the path is not a file it can save. The daemon's [LEVEL] log lines on that machine say what it tried.",
      LEVEL_FORBID,
    ].join("\n"),
  };
}

/** What the checkout is held at: the level's base (HEAD) and the upstream commit it could not reach. */
export type Held = { gitDir: string; from: string; to: string };

/**
 * Ask everyone a stuck level has not yet told of a file it holds now: each session about the conflicting files it last
 * wrote (of `ask`, those whose writer is around to merge them), as a machine wake. A reader told of every file it
 * holds (`toldAbout`; one in `level.told` with no list was told of all) hears nothing again. `due` is every file past
 * its grace, whoever it waits for. Each ask's full list is written to a file it names, and each file's three-way merge under the checkout's
 * merge directory. Each ask carries levelAskClientId,
 * which the pipeline page's ask shares, so a writer the page told already is answered with that ask, not a second.
 * A send that failed comes back in `failed` (by conversation) and is asked again on a later
 * pass with the same client id; a writer the server will never deliver to (a teammate's session) comes back in
 * `unreachable`, to be skipped for the rest of the episode. Readers in `skip` (given up, or waiting out a backoff after a
 * failed send) are not asked this pass.
 */
export async function tellWriters(deps: { sendBrief: SendBrief }, report: CheckoutReport, level: Extract<CheckoutLevel, { state: "stuck" }>, attribution: Pick<Attribution, "owners"> | null, held: Held, opts: { host?: string; now?: number; dir?: string; skip?: string[]; due?: string[]; ask?: string[]; toldAbout?: Record<string, string[]> } = {}): Promise<{ told: CheckoutTold[]; toldFiles: Record<string, string[]>; unreachable: string[]; failed: Array<{ who: string; why: string }> }> {
  const at = opts.now ?? Date.now();
  const host = opts.host ?? os.hostname();
  const due = opts.due ?? level.files;
  const { writers } = conflictGroups(opts.ask ?? due, attribution);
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
  const brief = async (who: string, mine: string[]) => {
    const list = listFile(report, who, opts.dir);
    fs.mkdirSync(path.dirname(list), { recursive: true });
    fs.writeFileSync(list, `${mine.join("\n")}\n`, { mode: TEMP_FILE_MODE });
    return heldBrief({ root: report.path, gitDir: held.gitDir, upstream: report.upstream, behind: report.behind, level: asked, mine, from: held.from, to: held.to, list, host, whose: "session" });
  };
  for (const [conversation, mine] of writers) {
    if (skip.has(conversation) || !isNews(conversation, mine)) continue;
    const { title, body } = await brief(conversation, mine);
    const message = formatSessionMessage("codecast", `${title}\n\n${body}`, { name: "level sweep" });
    // The writer's own files are in the id: an ask about a file it was not yet told of is a new one, also when that file
    // was held all along and only changed hands. The server drops a repeated id and answers as if it had sent it.
    const clientId = levelAskClientId({ device_id: report.device_id, path: report.path, files: due, mine, since: level.since, left: level.left, conversation });
    const outcome = await deps.sendBrief(conversation, message, clientId).catch(() => "failed" as const);
    if (outcome === "sent") {
      told.push({ at, files: mine.length, to: "session", conversation_id: conversation });
      toldFiles[conversation] = mine;
    }
    else if (outcome === "unreachable") unreachable.push(conversation);
    else failed.push({ who: conversation, why: "the send failed" });
  }
  return { told, toldFiles, unreachable, failed };
}

/**
 * After a sweep: each root's level state moved on, held files settled (settleBy), and every
 * checkout whose report changed sent (checkouts.report). Roots no longer on disk are reported gone.
 */
export async function reportCheckouts(outcomes: LevelSweepOutcome[], deps: { post: Post; sendBrief: SendBrief; deviceId: string; repositoryOf: (root: string) => string | null | Promise<string | null>; now?: number; log?: (line: string) => void; stateFile?: string; host?: string; budgetMs?: number; askDir?: string; attribute?: typeof attributeInSlices }): Promise<{ sent: number; filed: number }> {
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
    const repository = await deps.repositoryOf(o.root);
    if (!repository) continue;
    await yieldToLoop();
    const prev = state.roots[o.root] ?? {};
    const next = nextLevel(prev, o, now);
    const read = await checkoutReport(o.root, { repository, deviceId: deps.deviceId }, next.level, now, prev.grouped, left, deps.attribute);
    spend(read.attribution);
    let report = read.report;
    next.state.grouped = read.grouped;
    const level = report.level;
    // Held: HEAD is still where the level started. A level that raced a writer moved it, and briefed that writer itself.
    // Each file's grace runs from when it was first seen conflicting, so a file that joins a long hold waits its own.
    const seenAt = next.state.stuck?.seen ?? {};
    const heldFor = (f: string) => (level.state === "stuck" ? now - (seenAt[f] ?? level.since) : 0);
    const due = level.state === "stuck" ? level.files.filter((f) => heldFor(f) >= LEVEL_STUCK_FILE_MS) : [];
    let settled = false;
    if (level.state === "stuck" && due.length && "result" in o && report.head_sha === o.result.from) {
      try {
        // Held long past its grace, it reads for a full budget however little of the pass's is left.
        const overdue = level.files.every((f) => heldFor(f) >= LEVEL_IDLE_WRITER_MS);
        const attribution = read.attribution && !(read.attribution.partial && overdue) ? read.attribution : spend(await (deps.attribute ?? attributeInSlices)(o.root, level.files, now, overdue ? REPORT_BUDGET_MS : left))!;
        // Whose a file is stands on its last writer: until every transcript is read, nothing is asked or set aside,
        // however long it takes (what is read is kept, so each pass gets further).
        if (attribution.partial) throw new DeferFiling();
        const episode = next.state.stuck!;
        const askedFor = (f: string) => {
          const at = episode.askedAt?.[askKey(attribution.owners.get(f)?.conversationId ?? "", f)];
          return at === undefined ? null : now - at;
        };
        const { ask, aside } = settleBy(level.files, attribution, { now, heldFor, quietFor: (f) => quietFor(o.root, f, now), askedFor });
        // A reader whose last send failed waits out its backoff; one the server refused for good is not asked again.
        const attempts = { ...(episode.attempts ?? {}) };
        const waiting = Object.keys(attempts).filter((k) => now < (attempts[k]?.next ?? 0));
        // A level is all or nothing, so edits are set aside only once that frees every file it is held on.
        if (aside.length === level.files.length) {
          if (waiting.includes(ASIDE)) throw new DeferFiling();
          const n = (attempts[ASIDE]?.n ?? 0) + 1;
          next.state.stuck = { ...episode, attempts: { ...attempts, [ASIDE]: { n, next: now + levelSendBackoffMs(n) } } };
          const before = next.state.asides ?? [];
          // On disk at once: a daemon stopped before the pass ends must still tell the writer when it comes back.
          const keep = (asides: Aside[]) => {
            next.state.asides = [...before, ...asides];
            state.roots[o.root] = { ...next.state };
            saveCheckoutState(state, deps.stateFile);
          };
          const done = await setAside(o.root, level.files, attribution, deps.sendBrief, now, keep);
          keep("why" in done ? [] : done.asides);
          if ("why" in done) log(`[LEVEL] ${o.root}: held on ${level.files.length} file(s) nobody is working on, not set aside: ${done.why}`);
          else {
            settled = true;
            log(`[LEVEL] ${o.root}: levelled to ${done.to.slice(0, 9)}, ${done.asides.length ? `setting aside ${done.asides.flatMap((a) => a.files).join(", ")} (${done.ref})` : "setting nothing aside"}${done.note ? `; ${done.note}` : ""}`);
          }
          throw new DeferFiling();
        }
        const { told, toldFiles, unreachable, failed } = await tellWriters(deps, report, level, attribution, { gitDir: o.gitDir, from: o.result.from, to: o.result.to }, { host: deps.host, now, dir: deps.askDir, skip: [...(episode.unreachable ?? []), ...waiting], due, ask, toldAbout: episode.toldFiles });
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
        // From the first ask about a file; one an earlier daemon asked about without a time counts from now.
        const askedAt = { ...(episode.askedAt ?? {}) };
        for (const f of ask) {
          const c = attribution.owners.get(f)?.conversationId;
          if (c && knows[c]?.includes(f)) askedAt[askKey(c, f)] ??= now;
        }
        next.state.stuck = { ...episode, told: all, toldFiles: knows, askedAt, filed: undefined, attempts, unreachable: [...(episode.unreachable ?? []), ...unreachable] };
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
    const host = deps.host ?? os.hostname();
    const signal = (fingerprint: string, title: string, body: string) => deps.post("/cli/signal/add", {
      source: "level", kind: "bug", fingerprint, title, detail_md: body, subject: `level:${report.repository}`, project_path: o.root,
    });
    // Held far past every grace, by a file always being written, a writer never quiet, transcripts never read through or
    // a path that cannot be saved: one finding an episode, since otherwise only the daemon's log would say so.
    const stale = level.state === "stuck" && !settled ? level.files.filter((f) => heldFor(f) >= LEVEL_UNSETTLED_MS) : [];
    const stuck = next.state.stuck;
    if (stale.length && stuck && report.level.state === "stuck" && !toldOf(stuck).some((t) => t.to === "finding") && now >= (stuck.attempts?.[UNSETTLED]?.next ?? 0)) {
      const { title, body } = unsettledWords(report, stale, host);
      try {
        await signal(`level-unsettled:${deps.deviceId}:${o.root}:${stuck.since}`, title, body);
        const told: CheckoutTold[] = [...toldOf(stuck), { at: now, files: stale.length, to: "finding" }];
        next.state.stuck = { ...stuck, told, filed: undefined };
        report = { ...report, level: { ...report.level, told } };
        filed++;
      } catch (e) {
        const n = (stuck.attempts?.[UNSETTLED]?.n ?? 0) + 1;
        next.state.stuck = { ...stuck, attempts: { ...(stuck.attempts ?? {}), [UNSETTLED]: { n, next: now + levelSendBackoffMs(n) } } };
        log(`[LEVEL] ${o.root}: could not file the unsettled hold: ${(e as Error)?.message ?? e}`);
      }
    }
    if (next.state.asides?.length) {
      const finding = (title: string, body: string, a: Aside) => signal(`level-aside:${deps.deviceId}:${o.root}:${a.ref}`, title, body);
      next.state.asides = await tellResumed(o.root, next.state.asides, { sendBrief: deps.sendBrief, finding, upstream: report.upstream, host, now, log });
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
