// How a session's change enters a flow (docs/architecture/flows.md FL4). A
// session in a shared checkout leaves its edits uncommitted beside everyone
// else's; the flow runs on a commit of exactly that session's files, made from
// the frozen tree the way `cast ship checkout` makes its commits, on a branch
// of its own, so nothing in the shared tree moves. The commit is built on HEAD,
// the base its frozen content grew from, then replayed onto the freshly
// fetched upstream, so every stage tests the change on what it would land on.
//
// Every file the session wrote goes in. A file another session also changed
// goes in with only this session's lines when its own edits replay and the
// other writers' lines can be told apart from them (ownLines.ts); otherwise it
// goes in whole, carrying the other session's lines too, and the change names
// it as shared with why. Dropping a file the session wrote would run the flow
// on part of its change, which is worse than carrying a neighbour's edit the
// change names. A file whose last commit came after the session's edits (another
// change landed on it) is still the session's when those edits replay onto it
// and are still uncommitted; when another writer's lines there cannot be told
// apart from them, it is held out with why, never dropped unsaid. A refreeze
// keeps every file the change last held that still differs, and leaves out a
// file another live run of the same session froze.
//
// A checkout's change (`cast flow run --checkout`) is the whole shared tree's
// uncommitted pass, cut the way `cast ship checkout` plans one: a commit per
// session that wrote files, one for files no session's edit names, credentials
// and stale copies held out. It records which session wrote each file, so a
// stage's finding goes to the writers of the files it names.
import { buildCommits, freezeWorktree, type CommitSpec, type Frozen } from "../land/commitGroups.js";
import { isAncestor, replayOnto } from "../land/replay.js";
import { credentialContentReason, credentialReason, defaultMessage, freezeAndAttribute, makePlan, trailerFor, upstreamRef, type FrozenAttribution } from "../land/shipCheckout.js";
import { treeDiff } from "../land/level.js";
import { steerPlan } from "../land/shipCheckoutCli.js";
import type { SessionEdits } from "../land/attribute.js";
import { LOCKFILES } from "../land/scriptRuns.js";
import { readBlobs, type RosterRow } from "../land/scan.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync } from "../proc.js";
import { git, gitTry } from "../wipSnapshot.js";
import { BRIEF_TREE, branchChangePaths, claimedByOtherRuns, leftOutWhy, NO_BRANCH, restoreHeld, sessionMatches, setHeldAside, UNPROVEN, type FrozenChange } from "./flowChangeFile.js";
import { frozenUnder, readRebaseChain } from "./rebaseRecord.js";
import { originSupersedes, originTip } from "./originBranch.js";
import { ownLinesOf } from "./ownLines.js";
import { shippingUnpushed, unpushedCommits } from "./unpushedCommits.js";
import { worktreeMovedWords } from "@codecast/shared/contracts/runRestart";
import { reclaimMovedWorktree } from "./movedWorktree.js";
export { resumeAfterFix } from "./movedWorktree.js";
import type { RunHands } from "../lineTrialBranch.js";
export { frozenChangeContext, sessionMatches, writeFrozenChange, type FrozenChange } from "./flowChangeFile.js";

const idOf = (s: SessionEdits) => s.conversationId?.slice(0, 7) ?? s.sessionId.slice(0, 8);

/** No changed file in the checkout was written by the session: it has nothing uncommitted here. */
export class NoSessionChange extends Error {
  constructor(root: string, session: string, unproven: string[] = []) {
    super(`No uncommitted change in ${root} was written by session ${session}${unproven.length ? ` (left out: ${unproven.join(", ")}, ${UNPROVEN})` : ""}`);
  }
}

/**
 * Fetched first, as a ship plan fetches, so the stale-copy guard and the replay read upstream as it is now. Offline,
 * slow or asking for credentials, it gives up and upstream reads as last fetched.
 */
async function fetchUpstream(root: string, upstream: string): Promise<void> {
  if (upstream !== "HEAD") await fetchRef(root, upstream.split("/")[0], upstream.split("/").slice(1).join("/")).catch(() => {});
}

/** A fetch that gives up after a minute and never prompts for credentials. */
function fetchRef(root: string, remote: string, refspec: string) {
  return execFileAsync("git", ["-C", root, "fetch", "--quiet", remote, refspec], { encoding: "utf-8", timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

/** Each of `paths` that `commit` holds, with its blob; a path it lacks is absent. */
async function blobsAt(root: string, commit: string, paths: string[]): Promise<Map<string, string>> {
  return new Map(((await gitTry(root, ["ls-tree", "-r", "-z", commit, "--", ...paths])) ?? "").split("\0").filter(Boolean).map((l) => {
    const tab = l.indexOf("\t");
    return [l.slice(tab + 1), l.slice(0, tab).split(" ")[2]] as const;
  }));
}

/**
 * The upstream commit when it already holds every one of `paths` at its frozen content, so the change has nothing
 * left to land; else null. A checkout already holding upstream is not asked: there a match means its own commits
 * moved the file and the change moves it back.
 */
async function landedOn(root: string, frozen: Frozen, upstream: string, paths: string[]): Promise<string | null> {
  const upstreamSha = upstream === "HEAD" ? null : await gitTry(root, ["rev-parse", `${upstream}^{commit}`]);
  if (!upstreamSha || !paths.length || (await isAncestor(root, upstreamSha, frozen.base))) return null;
  const theirs = await blobsAt(root, upstreamSha, paths);
  const ours = new Map(frozen.changes.map((c) => [c.path, c.blob]));
  return paths.every((p) => (ours.get(p) ?? null) === (theirs.get(p) ?? null)) ? upstreamSha : null;
}

/** Why a frozen file stays out of every change (a credential, a stale copy), or undefined when it can go in. */
const heldReason = ({ credentials, stale }: Pick<FrozenAttribution, "credentials" | "stale">) =>
  (p: string) => credentials.get(p) ?? (stale.has(p) ? `a stale copy: ${stale.get(p)!.reason}` : undefined);

/**
 * Commit each spec's files at their frozen content on top of the checkout's
 * HEAD (the base their content grew from, so the diff reverts nothing), then
 * replay that onto the fetched upstream with the checkout's own unlanded
 * commits, as a ship does, and point `branch` at the result. When the replay
 * conflicts the branch stays on the HEAD-based commits and the change records
 * it is `behind`, for a later stage to resolve. The shared tree, its index and
 * HEAD are untouched. `base` is where the ship's push starts (the change's
 * $diff_base): upstream, or where HEAD left it when the change is behind, so
 * a review sees the checkout's own unpushed commits the ship carries with it.
 */
async function cutChange(root: string, frozen: Frozen, upstream: string, specs: CommitSpec[], branch: string, branchWas?: string): Promise<Pick<FrozenChange, "base" | "tip" | "behind" | "unpushed">> {
  const { tip: onHead } = await buildCommits(root, frozen, specs);
  let [base, tip] = [frozen.base, onHead];
  let behind: FrozenChange["behind"];
  // HEAD's own unpushed commits travel with the change; one the replay drops (upstream already holds it) does not.
  let unpushed = await unpushedCommits(root, frozen.base, upstream);
  const upstreamSha = upstream === "HEAD" ? null : await gitTry(root, ["rev-parse", `${upstream}^{commit}`]);
  if (upstreamSha && (await isAncestor(root, upstreamSha, frozen.base))) base = upstreamSha;
  else if (upstreamSha) {
    // A throw is a history the replay cannot carry (a merge commit in the checkout's own) or merge-tree failing, not a conflict.
    const replayed = await replayOnto(root, upstreamSha, onHead, upstreamSha)
      .catch((err: Error) => ({ ok: false as const, why: "unreplayable" as const, conflicts: [] as string[], reason: err.message }));
    if (replayed.ok) {
      [base, tip] = [upstreamSha, replayed.tip];
      unpushed = unpushed.filter((c) => !replayed.dropped.includes(c.sha));
    } else {
      behind = { upstream: upstreamSha, why: "why" in replayed ? replayed.why : "conflict", conflicts: replayed.conflicts, reason: replayed.reason };
      base = (await gitTry(root, ["merge-base", frozen.base, upstreamSha])) ?? frozen.base;
    }
  }
  await (branchWas ? moveBranch(root, branch, tip, branchWas) : git(root, ["update-ref", `refs/heads/${branch}`, tip]));
  return { base, tip, ...(behind ? { behind } : {}), ...(unpushed.length ? { unpushed } : {}) };
}

/** Move `branch` from `was` to `to`; a branch something else moved meanwhile (a commit made in the run's worktree) refuses. */
async function moveBranch(root: string, branch: string, to: string, was: string): Promise<void> {
  if ((await gitTry(root, ["update-ref", `refs/heads/${branch}`, to, was])) === null) throw committedOn(branch, await gitTry(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]), was);
}
const committedOn = (branch: string, now: string | null, was: string) =>
  new Error(`Something committed on ${branch} while the run froze the change again (it is at ${now?.slice(0, 10) ?? "nowhere"}, not ${was.slice(0, 10)}), so it is left as it is`);

/** How a held file another live run of the same session froze is said (previewSessionChange). */
const CLAIMED_BY = "another live run";

/** What a session's change would hold, read from the frozen tree: its files, the ones another session also wrote, and the ones held out. */
export async function previewSessionChange(root: string, session: string, only?: ReadonlyArray<string> | null, opts: { fetch?: boolean; wroteSince?: number; keep?: ReadonlyArray<string>; claimed?: ReadonlyMap<string, string> } = {}) {
  // Without an upstream, HEAD stands in: stale copies are still read from its history.
  const upstream = await upstreamRef(root).catch(() => "HEAD");
  if (opts.fetch !== false) await fetchUpstream(root, upstream);
  // A session that changed more than this change names the files that belong to it (paths or globs, repo-relative).
  // An entry is its exact path first: a route file such as app/task/[id].tsx, read only as a glob, is a character
  // class that matches nothing, and the file fell out of the change unseen (ct-102457).
  const entries = (only ?? []).map((e) => ({ e, glob: new Bun.Glob(e) }));
  const names = (entry: (typeof entries)[number], p: string) => entry.e === p || entry.glob.match(p);
  // A refreeze keeps every file the change last held that still differs: those are the run's, whatever the transcripts
  // still show of their writing. Read afresh, edits older than the file's last commit, or past what attribution reads
  // back, stopped counting, and a run of 14 files refroze to 2 (ct-112387).
  const keep = new Set(opts.keep ?? []);
  // A file another live run of this session froze (mapped to that run) is that run's: unnamed, it stays out of this change.
  const claimed = opts.claimed ?? new Map<string, string>();
  // A file the session wrote after `wroteSince` (a fix round's brief) is that fix's, named or not: a review fix that
  // adds a file outside the list the run started with went missing from the change and failed Local CI (ct-106686).
  const fixedBy = (s: SessionEdits, p: string) => opts.wroteSince !== undefined && (s.edits.get(p) ?? 0) > opts.wroteSince;
  const named = (s: SessionEdits, p: string) =>
    keep.has(p) || entries.some((entry) => names(entry, p)) || (!claimed.has(p) && (!entries.length || fixedBy(s, p)));
  // Only this change's files are checked for stale copies: the whole checkout's took 5+ minutes on a busy tree.
  const { frozen, attribution, credentials, stale } = await freezeAndAttribute(root, upstream, undefined, {
    vouched: { by: (s) => sessionMatches(s, session), paths: only ?? [] },
    staleScope: (a) => {
      const s = a.sessions.find((x) => sessionMatches(x, session));
      return new Set(s ? [...s.edits.keys()].filter((p) => named(s, p)) : []);
    },
  });
  const heldWhy = heldReason({ credentials, stale });
  const mine = attribution.sessions.find((s) => sessionMatches(s, session));
  // Files a command of the session's may have written: said, never taken.
  const unproven = [...attribution.unproven].filter(([, by]) => by.some((k) => sessionMatches({ conversationId: k, sessionId: k }, session))).map(([p]) => p).sort();
  if (!mine) throw new NoSessionChange(root, session, unproven);
  // Which changed files are the session's, and its own lines in those another session also changed (ownLines.ts).
  const lines = await ownLinesOf({ root, frozen, sessions: attribution.sessions, mine, idOf, eligible: (p) => named(mine, p) && !heldWhy(p) });
  const changed = frozen.changes.map((c) => c.path);
  const ownPaths = changed.filter((p) => lines.owns(p) || keep.has(p));
  const wrote = ownPaths.filter((p) => named(mine, p));
  // An entry that names none of the session's changed files is said, never dropped in silence.
  const unmatched = entries.filter((entry) => !ownPaths.some((p) => names(entry, p))).map(({ e }) => e);
  // A file holding the session's uncommitted lines beside another writer's it cannot cut apart, after a later commit
  // on it, is held with why: dropped unsaid, the change ran without the session's fix in it (ct-112387).
  const tangled = changed.filter((p) => !ownPaths.includes(p) && named(mine, p) && lines.tangled(p))
    .map((p) => ({ path: p, why: `its last commit came after this session's edits, which are still uncommitted, and they cannot be cut apart from another session's lines (${lines.tangled(p)}), so it stays out until those lines are committed` }));
  // A fix the session wrote after the brief to a file another run holds is said, so the brief names where it went.
  const elsewhere = ownPaths.filter((p) => claimed.has(p) && !named(mine, p) && fixedBy(mine, p))
    .map((p) => ({ path: p, why: `${CLAIMED_BY} ${claimed.get(p)} of this session froze it, so it ships there; name it with --only to move it into this change` }));
  const held = [...wrote.filter((p) => heldWhy(p)).map((p) => ({ path: p, why: heldWhy(p)! })), ...tangled, ...elsewhere];
  const kept = wrote.filter((p) => !heldWhy(p)).sort();
  // A file another session also changed goes in with only this session's lines when they can be told apart; one the
  // session left as committed drops out. The rest go in whole, named as shared with why.
  const { cuts, unchanged, shared } = lines.cut(kept);
  const paths = kept.filter((p) => !unchanged.has(p));
  const cut = cuts.size ? { ...frozen, changes: frozen.changes.map((c) => (cuts.has(c.path) ? { ...c, blob: cuts.get(c.path)! } : c)) } : frozen;
  // Every changed file the session touched that is in none of the above is named with why (leftOutWhy).
  const accounted = new Set([...paths, ...held.map((h) => h.path), ...unchanged]);
  const leftOut = changed.filter((p) => mine.edits.has(p) && !accounted.has(p)).sort()
    .map((p) => ({ path: p, why: leftOutWhy(named(mine, p), claimed.has(p) ? `${CLAIMED_BY} ${claimed.get(p)}` : null) }));
  // A glob takes no unproven file, so one it matches is said too: its exact path takes it.
  leftOut.push(...unproven.filter((p) => !accounted.has(p) && (!entries.length || entries.some((entry) => names(entry, p)))).map((p) => ({ path: p, why: UNPROVEN })));
  const landed = await landedOn(root, cut, upstream, paths);
  const unpushed = await shippingUnpushed(root, frozen.base, upstream);
  return { frozen: cut, upstream, session: idOf(mine), conversation: mine.conversationId ?? null, agentSession: mine.sessionId, paths, shared, held, leftOut, landed, unmatched, unpushed };
}

/** Why a session's previewed change has no file to freeze, or null when it has. */
export function nothingToFreeze({ session, paths, held, leftOut }: Pick<Awaited<ReturnType<typeof previewSessionChange>>, "session" | "paths" | "held" | "leftOut">): string | null {
  if (paths.length) return null;
  return `Session ${session} wrote nothing here that can go in a change${held.length ? ` (held: ${held.map((h) => `${h.path}, ${h.why}`).join("; ")})` : ""}${leftOut.length ? ` (left out: ${leftOut.map((l) => `${l.path}, ${l.why}`).join("; ")})` : ""}`;
}

/**
 * Commit the files `session` wrote, at their frozen content, and cut them onto
 * the freshly fetched upstream on `branch` (cutChange). `fetched` says the
 * caller's preview just fetched, so this does not fetch again. Throws when the
 * session wrote nothing that is changed.
 */
export async function freezeSessionChange(root: string, session: string, opts: { branch: string; worktree: string; title?: string | null; only?: ReadonlyArray<string> | null; fetched?: boolean; wroteSince?: number; keep?: ReadonlyArray<string>; claimed?: ReadonlyMap<string, string>; branchWas?: string }): Promise<FrozenChange> {
  const { frozen, upstream, session: id, conversation, paths, shared, held, leftOut, landed } = await previewSessionChange(root, session, opts.only, { fetch: !opts.fetched, wroteSince: opts.wroteSince, keep: opts.keep, claimed: opts.claimed });
  const nothing = nothingToFreeze({ session: id, paths, held, leftOut });
  if (nothing) throw new Error(nothing);
  const cut = await cutChange(root, frozen, upstream, [{ message: defaultMessage(opts.title ?? null, paths), paths }], opts.branch, opts.branchWas);
  return {
    source: "session", session: id, ...(conversation ? { conversation } : {}), ...cut, ...(landed ? { landed } : {}), branch: opts.branch, worktree: opts.worktree, paths, shared, held, ...(leftOut.length ? { left_out: leftOut } : {}),
    // A file a fix round added joins the list, so a later round's refreeze keeps it too; one another run holds does not.
    ...(opts.only?.length ? { only: [...opts.only, ...[...paths, ...held.filter((h) => !h.why.startsWith(CLAIMED_BY)).map((h) => h.path)].filter((p) => !opts.only!.includes(p) && !opts.only!.some((e) => new Bun.Glob(e).match(p)))] } : {}),
    ...(opts.title ? { title: opts.title } : {}),
  };
}

/** The sessions' rows a pass's commit messages are titled from. */
export type Roster = (ids: string[]) => Promise<RosterRow[] | null>;

/** A roster read from the inbox through `call` (a cliPost); an unreadable inbox titles nothing. */
export function inboxRosterVia(call: (route: string, body: Record<string, unknown>) => Promise<any>): Roster {
  return async (ids) => {
    const read = await call("/cli/inbox", { session_ids: ids, show_all: true, limit: ids.length + 5 }).catch(() => null);
    return (read?.sessions ?? []).map((r: any): RosterRow => ({ short_id: String(r.id).slice(0, 7), title: r.short_title || r.title || null, work_state: r.work_state ?? null }));
  };
}

/** Whether a changed file belongs to a refrozen pass: yes, no, or held out for the reason given. */
type Keep = (path: string, conversation: string | null, changed: Array<{ path: string; conversation: string | null }>) => boolean | string;

/** Nothing uncommitted in the checkout can ship: no change at all, or only held files. */
export class NoCheckoutChange extends Error {
  constructor(root: string, held: FrozenChange["held"]) {
    super(`Nothing uncommitted in ${root} can ship${held.length ? ` (held: ${held.map((h) => `${h.path}, ${h.why}`).join("; ")})` : ""}`);
  }
}

/** Why a file a `--hold` named stays out; a refreeze keeps it out by this. */
const HELD_BY_NAME = "held by --hold";

/**
 * What the whole checkout's change would hold, planned as `cast ship checkout`
 * plans a pass (makePlan): the shipping groups, one per session that wrote
 * files and one for files no session's edit names, each with its message, and
 * the files held out with why. `keep` narrows it to the files of a change
 * already frozen (a refreeze), given each file, the session that wrote it and
 * every changed file with its writer; a reason it returns holds the file out
 * with that reason. A pass needs an upstream to ship to, so a checkout without
 * one is refused.
 */
export async function previewCheckoutChange(root: string, opts: { roster?: Roster; keep?: Keep; fetch?: boolean; hold?: string } = {}) {
  const upstream = await upstreamRef(root);
  if (opts.fetch !== false) await fetchUpstream(root, upstream);
  const fa = await freezeAndAttribute(root, upstream);
  const plan = await makePlan(root, { roster: opts.roster, fetch: false, frozen: fa });
  // `--hold <groups>`: these sessions' files stay uncommitted in the checkout, as `cast ship checkout --hold` keeps them.
  const heldByName = new Set<string>();
  if (opts.hold) {
    const before = new Set(plan.groups.filter((g) => !g.ship).map((g) => g.id));
    steerPlan(plan, { hold: opts.hold });
    for (const g of plan.groups) if (!g.ship && !before.has(g.id)) for (const p of g.paths) heldByName.add(p);
  }
  const writerOf = (p: string) => fa.attribution.owners.get(p)?.conversationId ?? null;
  const changed = plan.groups.flatMap((g) => g.paths).map((p) => ({ path: p, conversation: writerOf(p) }));
  const verdict = (p: string) => opts.keep ? opts.keep(p, writerOf(p), changed) : true;
  const groups = plan.groups
    .filter((g) => g.ship)
    .map((g) => ({ ...g, paths: g.paths.filter((p) => verdict(p) === true) }))
    .filter((g) => g.paths.length);
  const heldWhy = heldReason(fa);
  const held = [
    ...plan.groups.filter((g) => !g.ship).flatMap((g) => g.paths).filter((p) => verdict(p) !== false).map((p) => ({ path: p, why: heldByName.has(p) ? HELD_BY_NAME : heldWhy(p) ?? "held" })),
    ...plan.groups.filter((g) => g.ship).flatMap((g) => g.paths).flatMap((p) => { const v = verdict(p); return typeof v === "string" ? [{ path: p, why: v }] : []; }),
  ];
  const landed = await landedOn(root, fa.frozen, upstream, groups.flatMap((g) => g.paths));
  return { frozen: fa.frozen, upstream, groups, held, landed, unpushed: await shippingUnpushed(root, fa.frozen.base, upstream) };
}

/**
 * Freeze the whole checkout's change: a commit per shipping group, with the
 * session trailer a ship pass adds for a team-visible session, cut onto the
 * freshly fetched upstream on `branch` (cutChange). `writers` maps each file to
 * the session that wrote it; a file no session's edit names has no entry.
 * Throws NoCheckoutChange when nothing can ship.
 */
export async function freezeCheckoutChange(root: string, opts: { branch: string; worktree: string; title?: string | null; roster?: Roster; keep?: Keep; fetched?: boolean; hold?: string; branchWas?: string }): Promise<FrozenChange> {
  const { frozen, upstream, groups, held, landed } = await previewCheckoutChange(root, { ...opts, fetch: !opts.fetched });
  if (!groups.length) throw new NoCheckoutChange(root, held);
  const cut = await cutChange(root, frozen, upstream, await Promise.all(groups.map(async (g) => ({ message: g.message.trim() + (await trailerFor(g)), paths: g.paths }))), opts.branch, opts.branchWas);
  const writers: NonNullable<FrozenChange["writers"]> = {};
  for (const g of groups) {
    const conversation = g.session?.conversation_id;
    if (conversation) for (const p of g.paths) writers[p] = { conversation, session: g.session!.id ?? conversation.slice(0, 7) };
  }
  return {
    source: "checkout", ...cut, ...(landed ? { landed } : {}), branch: opts.branch, worktree: opts.worktree, paths: groups.flatMap((g) => g.paths).sort(), shared: [], held, writers,
    ...(opts.title ? { title: opts.title } : {}),
  };
}

/** Something reset or rebased the run's worktree off the change as last frozen: the refreeze leaves it as it is. */
export class WorktreeMovedError extends Error {
  constructor(readonly head: string, readonly frozenTip: string, readonly branch: string) {
    super(worktreeMovedWords(head, frozenTip));
  }
}

/** A branch here holds commits origin never had: moving it to origin's tip would drop them. */
export class UnpushedCommitsError extends Error {}

/**
 * Bring origin's `branch` into the local branch of that name. A plain `fetch origin +b:b` is refused while a worktree
 * has `b` checked out (the run's own worktree does), so the tip is fetched alone and the ref moved with update-ref.
 * Origin's copy may be rewritten (each refreeze of a session's change force-pushes it), so the local branch may move
 * anywhere origin has been; what it never does is drop commits that only exist here. Those are commits neither in
 * origin's tip now nor in the tip last fetched from it (kept in refs/remotes/origin/<branch>, as originTip keeps it),
 * and they refuse the move with UnpushedCommitsError.
 */
export async function fetchBranch(root: string, branch: string): Promise<string> {
  const ref = (name: string) => git(root, ["rev-parse", "--verify", "--quiet", name]).then((s) => s.trim()).catch(() => "");
  const within = (rev: string, of: string) => !!of && git(root, ["merge-base", "--is-ancestor", rev, of]).then(() => true, () => false);
  // Read before the fetch: a clone's default refspec makes `fetch origin <ref>` move refs/remotes/origin/<branch> too.
  const fetched = await ref(`refs/remotes/origin/${branch}`);
  await git(root, ["fetch", "--quiet", "origin", `refs/heads/${branch}`]);
  const tip = (await git(root, ["rev-parse", "FETCH_HEAD"])).trim();
  const local = await ref(`refs/heads/${branch}`);
  if (local && local !== tip && !(await within(local, tip)) && !(await within(local, fetched))) {
    throw new UnpushedCommitsError(`${branch} here has commits origin does not (its tip ${local.slice(0, 10)}): moving it to origin's ${tip.slice(0, 10)} would drop them. Push them (git push origin ${branch}) or set them aside on another branch, then run this again`);
  }
  await git(root, ["update-ref", `refs/heads/${branch}`, tip]);
  await git(root, ["update-ref", `refs/remotes/origin/${branch}`, tip]);
  return tip;
}

/**
 * Throw why an earlier run's tree on another branch cannot be set aside for `branch` (putChangeInWorktree), reading
 * only. Returns the branch it is on and the processes in it that setting it aside stops, or refuses on when they do
 * not stop; null when it is on `branch` already.
 */
export async function checkEarlierTree(slug: string, earlier: string, branch: string, hands?: RunHands): Promise<{ on: string; busy: string[] } | null> {
  const on = await gitTry(earlier, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (on === branch) return null;
  if (!on) throw new Error(onNoBranchWords(slug, earlier, branch));
  const { treeAtWork } = await import("../lineTrialBranch.js");
  return { on, busy: (await treeAtWork(earlier, hands)).busy.map((p) => `${p.command || "?"} ${p.pid}`) };
}
const onNoBranchWords = (slug: string, earlier: string, branch: string) =>
  `The run's worktree ${earlier} is on no branch, so it cannot go onto the change's branch ${branch}: keep what it holds on a branch, release it (cast ws destroy ${slug}), then run this change again`;

/**
 * Put a change frozen for a run into the run's workspace `slug`, which an earlier run of the same flow and task may have
 * made (runner.ts runSlug names it per flow and task, not per branch; `earlier` is its tree). `acquire` makes or reuses
 * the workspace on the change's branch (`cast ws acquire --branch`), the one place that puts a workspace on a branch
 * and records it. An earlier tree on the change's branch is reused and reset to the tip, since the freeze moved the
 * branch under it. One on another branch (a second run on the task with a new branch: ct-101654's held -ledger for
 * -checks, Nov 26) is released first, as lineTrialBranch.ts freeBranch sets an earlier run's branch aside: what it left
 * uncommitted is committed onto that branch, which nothing else moves, and acquire then makes the workspace afresh on
 * the change's branch. Reset in place, the other branch took the change's tip, the workspace's record kept naming it
 * (so the next acquire failed its contract), and the refreeze refused the mismatch and stopped the run. Anything still
 * at work in the earlier tree refuses (clearTree), saying what to do, before anything of it moves.
 */
export async function putChangeInWorktree(repo: string, slug: string, earlier: string | null, change: Pick<FrozenChange, "branch" | "tip">, task: string, acquire: () => Promise<void>, hands?: RunHands): Promise<void> {
  const on = earlier ? await gitTry(earlier, ["symbolic-ref", "--quiet", "--short", "HEAD"]) : null;
  if (earlier && on !== change.branch) {
    if (!on) throw new Error(onNoBranchWords(slug, earlier, change.branch));
    const { freeBranch } = await import("../lineTrialBranch.js");
    const freed = await freeBranch(repo, slug, on, task, hands);
    if (freed?.committed) console.error(`Committed what an earlier run left uncommitted in ${earlier} onto ${on} as ${(await git(repo, ["rev-parse", on])).slice(0, 10)}, and released that worktree for ${change.branch}`);
  }
  await acquire();
  if (earlier && on === change.branch) await (await import("../workspace/reinstall.js")).resetAndReinstall(earlier, change.tip);
}

/**
 * The upstream commit when it holds every one of `paths` as the checkout holds them now (a file gone from both is
 * held too), so a change with nothing left uncommitted (another pass shipped it, or the level sweep pulled it in) has
 * landed; else null.
 */
async function pathsLandedOn(root: string, paths: string[], tip: string): Promise<string | null> {
  const upstream = await upstreamRef(root).catch(() => "HEAD");
  const sha = upstream === "HEAD" ? null : await gitTry(root, ["rev-parse", `${upstream}^{commit}`]);
  if (!sha || !paths.length) return null;
  const theirs = await blobsAt(root, sha, paths);
  // A file cut to the session's own lines landed as the change's tip has it, while the checkout still holds another
  // session's lines beside them (ownLines.ts).
  const pushed = await blobsAt(root, tip, paths);
  for (const p of paths) {
    const ours = fs.existsSync(path.join(root, p)) ? await git(root, ["hash-object", "--", p]) : null;
    const upstreamHas = theirs.get(p) ?? null;
    if (ours !== upstreamHas && (pushed.get(p) ?? null) !== upstreamHas) return null;
  }
  return sha;
}

// Directories a generator writes beside the sources it reads from their parent.
const GENERATED_DIRS = new Set(["_generated", "__generated__", "generated", "__snapshots__"]);
// Files a build writes at a repository's root.
const ROOT_GENERATED = new Set(["next-env.d.ts", "tsconfig.tsbuildinfo", ".pnp.cjs", ".pnp.loader.mjs", "worker-configuration.d.ts"]);

/**
 * The workspace members' directory patterns a JavaScript repository's root declares (package.json `workspaces`, as an
 * array or under `packages`, or pnpm-workspace.yaml's `packages`), or null when the root is no workspace root.
 */
function workspacePatterns(root: string): string[] | null {
  const read = (f: string) => { try { return fs.readFileSync(path.join(root, f), "utf-8"); } catch { return null; } };
  const pnpm = read("pnpm-workspace.yaml");
  if (pnpm !== null) {
    const listed = [...pnpm.matchAll(/^\s*-\s*['"]?([^'"#\s]+)['"]?/gm)].map((m) => m[1]).filter((g) => !g.startsWith("!"));
    return listed.length ? listed : null;
  }
  try {
    const ws = JSON.parse(read("package.json") ?? "{}").workspaces;
    const listed = (Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : []).filter((g: unknown): g is string => typeof g === "string" && !g.startsWith("!"));
    return listed.length ? listed : null;
  } catch {
    return null;
  }
}

/**
 * Whether a file no session's edit names, changed after a brief, is one a writer's shell made from what the writers
 * changed (`theirs`): a lockfile whose manifest a writer changed in its directory or below (at the root, the root's
 * own manifest, or in a workspace root any member's package.json, since an install there rewrites the one root
 * lockfile and a member's manifest shipped without it fails a frozen-lockfile install), a file beside a writer's changed source (the same directory, or a generator's directory whose
 * parent holds one), or a file a build writes at the root. Every session's work meets at the root, so a root file
 * is never made by a writer only because it sits beside one. Another session's `bun install` or codegen is neither.
 */
function madeByWriter(p: string, theirs: string[], workspaces: string[] | null): boolean {
  const dir = (f: string) => f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
  const base = (f: string) => f.slice(f.lastIndexOf("/") + 1);
  const under = (d: string, f: string) => d === "" ? dir(f) === "" : f.startsWith(`${d}/`);
  const manifests = LOCKFILES[base(p)];
  const member = (t: string) => dir(p) === "" && base(t) === "package.json" && !!workspaces?.some((g) => new Bun.Glob(g.replace(/\/+$/, "")).match(dir(t)));
  if (manifests) return theirs.some((t) => manifests.includes(base(t)) && (under(dir(p), t) || (manifests.includes("package.json") && member(t))));
  if (dir(p) === "") return ROOT_GENERATED.has(p) && theirs.length > 0;
  if (theirs.some((t) => dir(t) === dir(p))) return true;
  const segs = dir(p).split("/");
  return segs.some((seg, k) => GENERATED_DIRS.has(seg) && theirs.some((t) => under(segs.slice(0, k).join("/"), t)));
}

/**
 * A checkout's change frozen again: its files, any file one of its writers now holds (a fix may add a test), and,
 * when `since` is given (the brief went out then), any changed file no session's edit names that was written or
 * moved after it and that a writer's shell made from the writers' changes (madeByWriter: a lockfile, codegen output,
 * a `git mv` target with its source). A late file nothing of the writers' explains is held out with why, since it is
 * another session's `bun install` or codegen. Cut per writer as before. A pass whose files the checkout no longer
 * changes because upstream already holds them has landed: the change comes back as it was, with `landed` set.
 */
async function refreezeCheckoutChange(root: string, before: FrozenChange, branchWas: string, roster?: Roster, since?: number): Promise<FrozenChange> {
  const paths = new Set(before.paths);
  const writers = new Set(Object.values(before.writers ?? {}).map((w) => w.conversation));
  // A rename keeps a file's mtime and moves its ctime.
  const touched = (p: string) => { try { const st = fs.lstatSync(path.join(root, p)); return Math.max(st.mtimeMs, st.ctimeMs); } catch { return 0; } };
  const lateShellWrite = (p: string) => since !== undefined && touched(p) > since;
  // A `git mv` source is gone, so nothing dates it: it goes with its target when the target goes.
  const movedTo = new Map<string, string>();
  if (since !== undefined) {
    const entries = ((await gitTry(root, ["status", "--porcelain=v1", "-z", "--untracked-files=no"])) ?? "").split("\0");
    for (let i = 0; i < entries.length; i++) {
      if (!/^R|^.R/.test(entries[i])) continue;
      movedTo.set(entries[i + 1], entries[i].slice(3));
      i++;
    }
  }
  const workspaces = workspacePatterns(root);
  const heldByName = new Set(before.held.filter((h) => h.why === HELD_BY_NAME).map((h) => h.path));
  const keep: Keep = (p, conversation, changed) => {
    if (heldByName.has(p)) return HELD_BY_NAME;
    if (paths.has(p) || (!!conversation && writers.has(conversation))) return true;
    if (conversation) return false;
    if (movedTo.has(p)) return keep(movedTo.get(p)!, null, changed) === true;
    if (!lateShellWrite(p)) return false;
    const theirs = changed.filter((c) => !!c.conversation && writers.has(c.conversation)).map((c) => c.path);
    return madeByWriter(p, theirs, workspaces) || "changed after the brief, and no writer's change makes it (not its manifest's lockfile, nor generated beside its source)";
  };
  // The session the run was started from stays its subject: it hears findings that name none of the change's files.
  const subject = { ...(before.session ? { session: before.session } : {}), ...(before.conversation ? { conversation: before.conversation } : {}) };
  try {
    const change = await freezeCheckoutChange(root, {
      branch: before.branch, worktree: before.worktree, title: before.title ?? null, roster,
      keep, branchWas,
    });
    return { ...change, ...subject };
  } catch (err) {
    const landed = err instanceof NoCheckoutChange ? await pathsLandedOn(root, before.paths, before.tip) : null;
    if (!landed) throw err;
    return { ...before, landed };
  }
}

/**
 * A session's change frozen again: every file it last held that still differs, and any file the session wrote after
 * `since` (the fix's brief) even when the change's list does not name it, unless another live run of the session
 * froze it (claimedByOtherRuns); one whose files upstream now holds as the checkout does comes back as it was, landed.
 */
async function refreezeOwnChange(root: string, runDir: string, before: FrozenChange, branchWas: string, since?: number): Promise<FrozenChange> {
  try {
    return await freezeSessionChange(root, before.conversation ?? before.session!, {
      branch: before.branch, worktree: before.worktree, title: before.title ?? null, only: before.only ?? null, wroteSince: since,
      keep: before.paths, claimed: await claimedByOtherRuns(root, runDir, before), branchWas,
    });
  } catch (err) {
    const landed = err instanceof NoSessionChange ? await pathsLandedOn(root, before.paths, before.tip) : null;
    if (!landed) throw err;
    return { ...before, landed };
  }
}

/**
 * Record the run's worktree, as a git tree in the run's directory, before a brief goes out: a stage's finding names
 * that worktree, so the session may fix the change there and leave it uncommitted, and the refreeze carries whatever
 * differs from this record (refreezeSessionChange). What already differed is the run's own stations' writing. A
 * record already there is kept: a runner restarted mid-wait sends the brief again, and the session's edits from
 * before the restart are still its own. Writing the change again removes it (writeFrozenChange), so the next brief,
 * or the next run in the same directory, records afresh.
 */
export async function snapshotRunTree(tree: string, runDir: string): Promise<void> {
  const file = path.join(runDir, BRIEF_TREE);
  if (fs.existsSync(file)) return;
  const { tree: at } = await freezeWorktree(tree);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(file, `${at}\n`);
}

type TreeCarry = { head: string; commit: string; held: FrozenChange["held"] };

// A lockfile, a generated directory's file, or a file a build writes at the root: kept only when a source beside it changed.
const generated = (p: string) => !!LOCKFILES[p.slice(p.lastIndexOf("/") + 1)] || ROOT_GENERATED.has(p) || p.split("/").slice(0, -1).some((s) => GENERATED_DIRS.has(s));

/**
 * The session's uncommitted edits in the run's worktree `tree`, committed on its HEAD off every ref: each file that
 * differs from the tree recorded at the brief (snapshotRunTree; from HEAD when none was recorded). Every such write is
 * the session's own, a file put back as an older version or deleted included. A credential written there stays out,
 * with why, and so does a written lockfile or generated file that neither the change's own files nor the session's
 * other edits make; a deletion is always carried. `seen` is the worktree as read, `carry` null when it changed
 * nothing. A tree off the change's branch with such edits refuses: the reset would lose them.
 */
async function treeCarry(tree: string, runDir: string, change: FrozenChange): Promise<{ seen: string; carry: TreeCarry | null }> {
  const now = await freezeWorktree(tree);
  const recorded = (() => { try { return fs.readFileSync(path.join(runDir, BRIEF_TREE), "utf-8").trim(); } catch { return null; } })();
  const since = recorded || (await git(tree, ["rev-parse", `${now.base}^{tree}`]));
  const touched = new Set((await treeDiff(tree, since, now.tree)).map((e) => e.path));
  const changes = now.changes.filter((c) => touched.has(c.path));
  if (!changes.length) return { seen: now.tree, carry: null };
  const on = await gitTry(tree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (on !== change.branch) throw new Error(`The run's worktree ${tree} is ${on ? `on ${on}` : "on no branch"}, not the change's branch ${change.branch}, and holds uncommitted edits (${changes.map((c) => c.path).join(", ")}), so it is left as it is`);
  const written = changes.filter((c) => c.blob);
  const held = new Map<string, string>();
  const texts = await readBlobs(tree, written.map((c) => c.blob!));
  for (const c of written) {
    const why = carriedCredential(c.path, texts.get(c.blob!) ?? null);
    if (why) held.set(c.path, why);
  }
  // What makes a lockfile or generated file: the change's own files, and the session's other edits here. A branch's
  // files are all it changes off the default branch; its recorded base is only where the run found it.
  const committed = rebuiltFrom(change)
    ? ((await gitTry(tree, ["diff", "--name-only", "--no-renames", change.base, now.base])) ?? "").split("\n").filter(Boolean)
    : branchChangePaths(tree, change.branch);
  const sources = [...committed, ...changes.map((c) => c.path)].filter((p) => !held.has(p) && !generated(p));
  const workspaces = workspacePatterns(tree);
  for (const c of written) {
    if (!held.has(c.path) && generated(c.path) && !madeByWriter(c.path, sources, workspaces)) held.set(c.path, "a lockfile or generated file that nothing the change or the session's other edits changed makes");
  }
  const paths = changes.map((c) => c.path).filter((p) => !held.has(p));
  const trailer = change.conversation ? await trailerFor({ session: { conversation_id: change.conversation } }) : "";
  const { tip } = paths.length ? await buildCommits(tree, now, [{ message: `Edits left uncommitted in the run's worktree${trailer}`, paths }]) : { tip: now.base };
  return { seen: now.tree, carry: { head: now.base, commit: tip, held: [...held].map(([p, why]) => ({ path: p, why })) } };
}

/** Replay `from..top` onto `onto`; a merge commit or a conflict refuses with why, and nothing moves. */
async function replayCarry(root: string, from: string, top: string, onto: string, against: string): Promise<string> {
  const replayed = await replayOnto(root, from, top, onto).catch((err: Error) => {
    throw new Error(`The run's worktree holds history the run cannot carry onto ${against} (${err.message}), so it is left as it is`);
  });
  if (!replayed.ok) throw new Error(`The edits in the run's worktree conflict with ${against} (${replayed.reason}), so it is left as it is`);
  return replayed.tip;
}

/**
 * A change frozen again from a checkout, with what the run's worktree holds over the last freeze replayed on top:
 * the session's commits and carried edits there (`top`), and those of earlier rounds (over `frozen_tip`), so a fix
 * made in the run's worktree stays in the change through every later refreeze. A change that came back as it was
 * (landed) with nothing new carried is returned as it is, landed only while upstream also holds what was carried.
 */
async function carryOntoFreeze(root: string, before: FrozenChange, change: FrozenChange, top: string, left: string): Promise<FrozenChange> {
  const asItWas = change.tip === before.tip;
  const under = asItWas ? before.frozen_tip ?? before.tip : change.tip;
  const from = asItWas ? before.tip : before.frozen_tip ?? before.tip;
  if (top === from) {
    const carried = before.carried ?? [];
    if (!change.landed || !carried.length) return change;
    const [ours, theirs] = await Promise.all([blobsAt(root, before.tip, carried), blobsAt(root, change.landed, carried)]);
    if (carried.every((p) => ours.get(p) === theirs.get(p))) return change;
    const { landed: _, ...rest } = change;
    return rest;
  }
  const tip = await replayCarry(root, from, top, change.tip, "the change frozen again from the checkout");
  if (tip === change.tip) return change;
  await moveBranch(root, change.branch, tip, left);
  const carried = (await git(root, ["diff", "--name-only", under, tip])).split("\n").filter(Boolean);
  const { landed: _, ...rest } = change;
  return { ...rest, tip, frozen_tip: under, carried };
}

/**
 * Every head the run's own stations put on origin's branch since it started, so origin held each: the PR station's
 * push and what it stands for (pr.json `head_sha`, `local_sha`, the round's `rebases`), and the rebases Merge and the
 * PR station pushed (rebase.json's chain).
 */
function pushedHeads(runDir: string, branch: string): string[] {
  const read = (file: string): Record<string, any> | null => { try { return JSON.parse(fs.readFileSync(path.join(runDir, file), "utf-8")); } catch { return null; } };
  const pr = read("pr.json");
  const mine = pr?.branch === branch ? pr : null;
  const links = [...((mine?.rebases ?? []) as Array<{ from?: unknown; to?: unknown }>), ...readRebaseChain(runDir)];
  const heads = [mine?.head_sha, mine?.local_sha, ...links.flatMap((r) => [r.from, r.to])];
  return [...new Set(heads.filter((h): h is string => typeof h === "string" && !!h))];
}

/**
 * Where a named branch stands now: the branch here (`head`) with what the run's worktree added since the last freeze
 * on it (`top`: the session's commits there and its carried edits). The session may also fix it from another
 * machine, its commit reaching this checkout only through origin. Origin's tip is the change's, with the run's own
 * unpushed work replayed onto it here: what the branch here holds over the newest commit under it that origin is
 * known to have held (`from`), and that origin's tip does not hold now. Origin held: its tip at the last freeze
 * (`remote_tip`), what the run's own stations pushed (pushedHeads), what this checkout fetched since that freeze
 * (the remote-tracking branch's reflog after `frozen_at`), and its tip now. Nothing origin held is replayed, so a
 * commit a force-push or a rewind took off origin stays off, and a commit origin already has is not applied twice. A
 * branch here that sits on none of those, while origin moved off its tip at the last freeze, was rebased: the run
 * cannot tell its own commits from origin's, and refuses. With nothing recorded at all, origin held nothing of the
 * branch until someone pushed it, and only what the branch here adds over the branch as the run found it is the run's own. Nothing is pushed: the PR station
 * pushes the branch. A worktree rewritten off the last freeze is the change as it stands. A conflict refuses, and
 * nothing moves.
 */
async function branchCarry(root: string, runDir: string, before: FrozenChange, head: string, top: string): Promise<{ tip: string; remote_tip?: string }> {
  const remote = await originTip(root, before.branch);
  if (!remote) return { tip: top };
  const seen = { remote_tip: remote };
  if (!(await isAncestor(root, before.tip, head))) {
    // Rewritten off the last freeze: the worktree is the change, unless origin has superseded it since. Union's PR
    // station moves the worktree onto origin's tip without a freeze; the session then rebases and pushes again from its
    // own checkout, and the worktree's copy is the stale one (ct-102179).
    if (!(await originSupersedes(root, before.branch, head, remote))) return { tip: top, ...seen };
    return { tip: top === head ? remote : await replayCarry(root, head, top, remote, `origin's ${before.branch} at ${remote.slice(0, 10)}`), ...seen };
  }
  const recorded = [...new Set([...(before.remote_tip ? [before.remote_tip] : []), ...pushedHeads(runDir, before.branch)])];
  // What this checkout fetched since the last freeze; with no time recorded for it, nothing counts.
  const since = before.frozen_at ? Math.floor(before.frozen_at / 1000) : Infinity;
  const fetched = ((await gitTry(root, ["reflog", "show", "-n", "50", "--date=unix", "--format=%H %gd", `refs/remotes/origin/${before.branch}`])) ?? "").split("\n");
  const news = fetched.flatMap((l) => {
    const at = Number(/@\{(\d+)\}/.exec(l)?.[1]);
    return at >= since ? [l.slice(0, l.indexOf(" "))] : [];
  });
  const candidates = [...new Set([remote, ...recorded, ...news, ...((await isAncestor(root, before.tip, remote)) ? [before.tip] : [])])];
  let from: string | null = null;
  let nearest = Infinity;
  for (const h of candidates) {
    // A tip origin held that this checkout no longer has (a reflog entry pruned since) holds nothing here.
    if (!(await isAncestor(root, h, head).catch(() => false))) continue;
    const ahead = Number(await git(root, ["rev-list", "--count", `${h}..${head}`]));
    if (ahead < nearest) [from, nearest] = [h, ahead];
  }
  // Origin held nothing the run knows of, yet holds the branch now: someone pushed it, as the change stands for them
  // (its author rebasing it in another checkout and pushing it for the first time, as a conflict brief asks). The
  // branch as the run found it (`base`) is the author's, not the run's: only what the run added over it (earlier
  // rounds' carries, the worktree's edits) is replayed. Replaying the author's change onto its own rewrite conflicted
  // with itself (jx77swd, jx7a9zn, 2026-12-11).
  if (!from && !recorded.length) {
    from = (await gitTry(root, ["merge-base", remote, before.tip])) ?? before.tip;
    if (before.base && before.base !== from && (await isAncestor(root, from, before.base).catch(() => false)) && (await isAncestor(root, before.base, head).catch(() => false))) from = before.base;
  }
  if (!from) {
    if (remote === before.remote_tip) return { tip: top, ...seen };
    throw new Error(`Origin's ${before.branch} moved to ${remote.slice(0, 10)} since the last freeze, and the branch here sits on nothing origin is known to have held (${recorded.map((h) => h.slice(0, 10)).join(", ")}): it was rebased, so the run cannot tell its own commits from origin's. Nothing moved: bring the two together (push the branch from here, or rebase it onto origin's), then end the turn again`);
  }
  // What origin's tip already holds is not replayed: from rises to where the two last met, when that is above it.
  const met = await gitTry(root, ["merge-base", remote, top]);
  if (met && met !== from && (await isAncestor(root, from, met))) from = met;
  return { tip: from === top ? remote : await replayCarry(root, from, top, remote, `origin's ${before.branch} at ${remote.slice(0, 10)}`), ...seen };
}

/** Whether a change is frozen again from a checkout (the session's own edits, or a checkout's), not read off its branch. */
const rebuiltFrom = (change: FrozenChange) => change.source === "checkout" || (change.source === "session" && !change.pushed);

/**
 * Why a file the run carries from its worktree is a credential, or null. A template of one (`.env.example`,
 * `*.sample`, `*.template`) is not one by its name, but its content is read all the same: a live key in it is one.
 */
const carriedCredential = (p: string, text: string | null) => (/\.(example|sample|template)$/i.test(p) ? credentialContentReason(text) : credentialReason(p, text));

/**
 * A credential the session committed in the run's worktree since a change frozen from a checkout was last frozen
 * refuses the refreeze, naming it: the run would carry that commit into the change, and rewriting the session's own
 * commit is not the run's to do. A branch's commits are the session's own push, as from anywhere, and are not read.
 * Nothing has moved when it refuses.
 */
async function refuseCommittedCredentials(root: string, last: string, head: string): Promise<void> {
  if (head === last) return;
  const from = (await gitTry(root, ["merge-base", last, head])) ?? last;
  const written = (await treeDiff(root, from, head)).filter((e) => e.dst);
  const texts = await readBlobs(root, written.map((e) => e.dst!));
  const found = written.flatMap((e) => {
    const why = carriedCredential(e.path, texts.get(e.dst!) ?? null);
    return why ? [`${e.path} (${why})`] : [];
  });
  if (found.length) throw new Error(`The session committed ${found.join(", ")} in the run's worktree, which the change never carries: take it out of those commits and end the turn again. Nothing moved`);
}

/**
 * Freeze a session's change again, after the session worked on what a stage
 * found (flows.md FL4): the same files cut the same way, on the same branch, so
 * the run's worktree follows the new tip and every later stage reads the change
 * as it stands now. A checkout's change is frozen again from the checkout as it
 * is now (refreezeCheckoutChange). What the session left uncommitted in the run's
 * worktree is carried first (treeCarry), and the branch moves only once all of it
 * is on the new tip. A worktree written to while this runs is read again once;
 * one still moving after that is left as it is. Returns the new change, whether
 * anything moved, and what the carry held out.
 */
export async function refreezeSessionChange(root: string, runDir: string, worktreePath: string | null, opts: { roster?: Roster; since?: number; resume?: string | null } = {}): Promise<{ change: FrozenChange; moved: boolean; held: FrozenChange["held"] }> {
  const { readFrozenChange, writeFrozenChange } = await import("./flowChangeFile.js");
  const before = readFrozenChange(runDir);
  if (!before || (rebuiltFrom(before) && !before.session && before.source !== "checkout")) throw new Error("The run's change did not come from a session, so there is no session's change to freeze again");
  const rebuilt = rebuiltFrom(before);
  // A named branch is the change: a session that moved the worktree off it (to fix the change from elsewhere) pushed the fix there.
  const on = !rebuilt && worktreePath ? await gitTry(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]) : before.branch;
  if (on !== before.branch) {
    const back = await reclaimMovedWorktree(root, worktreePath!, before, on, (head) => branchCarry(root, runDir, before, head, head), opts.resume ?? null);
    writeFrozenChange(runDir, back.change);
    return { ...back, held: [] };
  }
  // The branch where it is now; one gone with its worktree's directory is NO_BRANCH, which a move then creates.
  const branchAt = async () => (await gitTry(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${before.branch}`])) ?? NO_BRANCH;
  for (let reads = 1; ; reads++) {
    // The branch as the refreeze found it, read before the worktree: every move the refreeze makes is from where it
    // last left it, so a commit made in the run's worktree in between refuses rather than being written over.
    const branchWas = rebuilt ? await branchAt() : "";
    const { seen, carry } = worktreePath ? await treeCarry(worktreePath, runDir, before) : { seen: null, carry: null };
    const head = carry?.head ?? (worktreePath ? await git(worktreePath, ["rev-parse", "HEAD"]) : rebuilt ? before.tip : await branchAt().then<string>((at) => (at === NO_BRANCH ? before.tip : at)));
    const top = carry?.commit ?? head;
    let change: FrozenChange;
    // Where this refreeze leaves the branch. A named branch's refreeze moves nothing.
    let left = head;
    if (rebuilt) {
      // The run's worktree holds the change as last frozen, or a rebase of it this run's station recorded (Union's
      // landing squashes it onto the default branch): one reset or rebased otherwise holds something else.
      const under = await frozenUnder(runDir, before.tip, head, (base, at) => isAncestor(root, base, at));
      if (!under) throw new WorktreeMovedError(head, before.tip, before.branch);
      await refuseCommittedCredentials(root, under, head);
      // What the worktree holds over that rebase is the session's own, carried as if made on the change as last frozen.
      const own = under === before.tip ? top : top === under ? before.tip : await replayCarry(root, under, top, before.tip, "the change as last frozen");
      change = before.source === "checkout" ? await refreezeCheckoutChange(root, before, branchWas, opts.roster, opts.since) : await refreezeOwnChange(root, runDir, before, branchWas, opts.since);
      // The freeze moved the branch to its tip, or left it (a change that came back landed): anywhere else, something committed.
      left = await branchAt();
      if (left !== change.tip && left !== branchWas) throw committedOn(before.branch, left, change.tip);
      // The branch goes back where the refreeze found it when the carry cannot go on top.
      const frozen = change;
      change = await carryOntoFreeze(root, before, change, own, left).catch(async (err) => {
        await moveBranch(root, before.branch, branchWas, left);
        throw err;
      });
      if (change.tip !== frozen.tip) left = change.tip;
    } else {
      // A named branch or pull request is the change: the session fixes it by committing there (a pull request's by
      // pushing), here or from elsewhere. The worktree is on it (above), so the reset moves the branch here.
      change = { ...before, ...(await branchCarry(root, runDir, before, head, top)) };
    }
    // A write while the refreeze ran would be lost to the reset: read the worktree once more first. A commit made there
    // is a write too: it moves HEAD and leaves the files as they were. HEAD reads `left` when the worktree is on the branch.
    const again = worktreePath ? await freezeWorktree(worktreePath) : null;
    const attached = again && rebuilt && (await gitTry(worktreePath!, ["symbolic-ref", "--quiet", "--short", "HEAD"])) === before.branch;
    const expectedHead = attached ? left : head;
    if (again && (again.tree !== seen || again.base !== expectedHead)) {
      // The branch goes back only from where this refreeze left it: a commit on top of that is the session's own.
      if (rebuilt) await moveBranch(root, before.branch, branchWas, left);
      if (reads < 2) continue;
      throw new Error(`The run's worktree ${worktreePath} kept changing while the run froze the change again, so it is left as it is`);
    }
    if (carry?.held.length) change.held = [...change.held.filter((h) => !carry.held.some((c) => c.path === h.path)), ...carry.held];
    const tree = (rev: string) => git(root, ["rev-parse", `${rev}^{tree}`]).then((s) => s.trim()).catch(() => rev);
    const moved = (await tree(before.tip)) !== (await tree(change.tip));
    // The run's worktree holds no work of its own: it is the change, so it follows the new tip. What the reset puts
    // back is what the run's own stations wrote there before the brief; what the carry held out waits in the run's directory.
    if (worktreePath) {
      if (carry) setHeldAside(worktreePath, runDir, carry.held);
      // A reset that fails puts back what the run controls: the held files, change.json unwritten, and the branch where
      // the refreeze found it, from where it left it (a commit there, which may be why the reset failed, refuses and stays).
      await (await import("../workspace/reinstall.js")).resetAndReinstall(worktreePath, change.tip).catch(async (err: Error) => {
        if (carry) restoreHeld(worktreePath, runDir, carry.held);
        await moveBranch(root, before.branch, rebuilt ? branchWas : head, left);
        const kept = top !== head ? ` The session's edits are kept in commit ${top.slice(0, 10)}: \`git -C ${worktreePath} checkout ${top.slice(0, 10)} -- .\` puts them back.` : "";
        throw new Error(`Could not reset the run's worktree to the change (${err.message.split("\n").find((l) => /error|fatal/i.test(l))?.trim() || err.message.split("\n")[0]}). The worktree may be partly reset; the branch is back at ${(rebuilt ? branchWas : head).slice(0, 10)} and the change as it was.${kept}`);
      });
    }
    writeFrozenChange(runDir, change);
    return { change, moved, held: carry?.held ?? [] };
  }
}
