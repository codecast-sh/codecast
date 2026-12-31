// The line's merge step (docs/architecture/the-line.md L12): what the shipped
// line's `merge` node runs after an approved review. It asks the server
// whether this run's line may merge (the role's merge authority, its daily
// limit, the line's own switch), checks the branch is green and lands on the
// default branch without a merge commit (replayed onto it when the default
// branch has moved on), pushes, and records the merge so the role reports
// it. A default branch GitHub protects is never pushed to: the change lands
// through a pull request, the branch's own or one this opens. Every refusal
// exits 0 with one line saying why: an approved task whose merge is left to
// a person is not a failed run.

import { poolCiOn, poolStandsIn } from "./workflow/poolCi.js";
import type { Shown } from "./workflow/landingAsk.js";
import { GIT_PUSH } from "./gitPush.js";
import { spawnSync } from "./proc.js";
import { withIndexLockRecoverySync } from "./gitIndexLock.js";

export type Exec = (cmd: string, args: string[], cwd: string, env?: Record<string, string>) => { status: number; stdout: string; stderr: string };

const EXEC_TIMEOUT_MS = 120_000;

export const defaultExec: Exec = (cmd, args, cwd, env) => cmd === "git"
  ? withIndexLockRecoverySync(cwd, () => execOnce(cmd, args, cwd, env), (r) => (r.status === 0 ? null : r.stderr), env ? { ...process.env, ...env } : undefined)
  : execOnce(cmd, args, cwd, env);

/** The default, 1 MB, stops git as it lists a long history (contentsHeld: 15 MB for 14,000 commits). */
const EXEC_MAX_OUTPUT = 512 * 1024 * 1024;
const execOnce: Exec = (cmd, args, cwd, env) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_OUTPUT, ...(env ? { env: { ...process.env, ...env } } : {}) });
  // A command that never exited (the time limit's kill, the OOM killer, a spawn error) leaves no stderr of its own, and a
  // caller quoting it said nothing: Land's "git rebase failed: " on a loaded host (ct-111813, ct-112218).
  const ended = r.status != null ? "" : (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
    ? `${cmd} ${args[0] ?? ""} was stopped at its ${EXEC_TIMEOUT_MS / 1000}s limit`
    : r.signal ? `${cmd} ${args[0] ?? ""} was killed by ${r.signal}` : `${cmd} ${args[0] ?? ""} did not run: ${r.error?.message ?? "no exit status"}`;
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: [r.stderr ?? "", ended].filter(Boolean).join("\n") };
};

export type MergeCheck = {
  allowed: boolean;
  reason: string | null;
  on: boolean;
  used: number;
  limit: number | null;
  role: { handle: string; short_id: string; name: string } | null; // null: no role started the run; `authorized` says whose word lets it merge
  authorized?: { user_id: string; why: string; shown?: Shown };
  task: { short_id: string; title: string; pr_url: string | null } | null;
};

export type MergeOutcome =
  | { kind: "merged"; sha: string; into: string; via: "pr" | "push"; pr_url?: string }
  | { kind: "left"; reason: string };

/** The checks a pull request must show before the line merges: every
 *  reported check concluded well. Unknown shapes refuse, never pass. */
export function checksGreen(rollup: unknown): { green: boolean; detail: string } {
  if (!Array.isArray(rollup)) return { green: false, detail: "no check rollup" };
  if (rollup.length === 0) return { green: true, detail: "no checks reported" };
  const bad: string[] = [];
  for (const c of rollup as any[]) {
    const state = String(c?.conclusion ?? c?.state ?? "").toUpperCase();
    const ok = ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(state);
    if (!ok) bad.push(`${c?.name ?? c?.context ?? "check"}=${state || "pending"}`);
  }
  return bad.length ? { green: false, detail: bad.join(", ") } : { green: true, detail: `${rollup.length} checks green` };
}

/** Why a pull request's green rollup is not enough yet: the repository's own CI pool runs its CI in GitHub's place and
 *  has not reported on it, so nothing that ran its tests is among those checks. Null when nothing is missing; a ci.toml that
 *  cannot be read is a reason too. */
function poolSilent(exec: Exec, cwd: string, into: string, rollup: unknown): string | null {
  const pool = poolCiOn(exec, cwd, into);
  if (!pool) return null;
  if ("unread" in pool) return pool.unread;
  if ((rollup as any[]).some((c) => (c?.context ?? c?.name) === pool.landing)) return null;
  const standsIn = poolStandsIn(exec, cwd, pool);
  if (!standsIn) return null;
  return `${pool.landing} has not reported${standsIn === true ? "" : `, and ${standsIn.unread}`}`;
}

/** Merge `branch` into `into`. With a pull request, `mergePullRequest` after
 *  its checks are green; without one, a fast forward push onto the default
 *  branch of what landingCommit says lands, read again when the default branch
 *  moves between the read and the push, unless GitHub protects the default
 *  branch: then the branch's open pull request merges on the same terms, and
 *  with none one is opened (titled `title`) and the merge waits for its checks. Given `expected`, only that head lands. */
export function mergeBranch(args: { cwd: string; branch: string; into: string; pr_url: string | null; title?: string; expected?: string; exec?: Exec; wait?: Wait }): MergeOutcome {
  const exec = args.exec ?? defaultExec;
  const { cwd, branch, into } = args;
  const fetch = fetchOrigin(exec, cwd, [branch, into], args.wait);
  if (fetch.status !== 0) return { kind: "left", reason: `git fetch failed: ${(fetch.stderr || fetch.stdout).trim().split("\n")[0]}` };
  const headOf = exec("git", ["rev-parse", `origin/${branch}`], cwd);
  if (headOf.status !== 0) return { kind: "left", reason: `no branch ${branch} on origin` };
  const sha = headOf.stdout.trim();
  if (args.expected && sha !== args.expected) return { kind: "left", reason: `${branch} moved to ${sha.slice(0, 10)} after ${args.expected.slice(0, 10)} was cleared to land` };
  if (args.pr_url) {
    const view = exec("gh", ["pr", "view", args.pr_url, "--json", "statusCheckRollup,mergeable,state"], cwd);
    if (view.status !== 0) return { kind: "left", reason: `gh pr view failed: ${(view.stderr || view.stdout).trim().split("\n")[0]}` };
    let info: any;
    try { info = JSON.parse(view.stdout); } catch { return { kind: "left", reason: "gh pr view returned no JSON" }; }
    if (info.state && info.state !== "OPEN") return { kind: "left", reason: `the pull request is ${String(info.state).toLowerCase()}` };
    const checks = checksGreen(info.statusCheckRollup);
    if (!checks.green) return { kind: "left", reason: `checks are not green: ${checks.detail}` };
    const silent = poolSilent(exec, cwd, into, info.statusCheckRollup);
    if (silent) return { kind: "left", reason: `checks are not green: ${silent}` };
    if (info.mergeable && info.mergeable !== "MERGEABLE") return { kind: "left", reason: `the pull request is ${String(info.mergeable).toLowerCase()}` };
    const onto = exec("git", ["rev-parse", `origin/${into}`], cwd).stdout.trim();
    const undone = onto ? undoneChanges(exec, cwd, onto, sha) : [];
    if (undone.length) return { kind: "left", reason: undoneReason(branch, into, undone) };
    const merged = mergePullRequest(exec, cwd, { pr: args.pr_url, branch, head: sha, into, wait: args.wait });
    if ("reason" in merged) return { kind: "left", reason: merged.reason };
    return { kind: "merged", sha: merged.sha, into, via: "pr", pr_url: args.pr_url };
  }
  // No pull request, onto a branch GitHub protects: a push would land past its rules (ct-95361's old onefix graph
  // pushed three commits onto Union's main past its required checks on Nov 28, and one turned it red). A pull request
  // opened here is not merged in the same step: until its checks register, its rollup reads empty, which is green.
  const guard = protectedOnGitHub(exec, cwd, into);
  if (guard) {
    const open = openPullRequestOf(exec, cwd, branch, into);
    if ("reason" in open) return { kind: "left", reason: `${guard}, and ${open.reason}` };
    if (open.url) {
      const out = mergeBranch({ ...args, pr_url: open.url });
      return out.kind === "left" ? { kind: "left", reason: `${guard}, so ${branch} lands through ${open.url}: ${out.reason}` } : out;
    }
    const opened = createPullRequest(exec, cwd, branch, into, args.title);
    if ("reason" in opened) return { kind: "left", reason: `${guard}, and ${opened.reason}` };
    return { kind: "left", reason: `${guard}, so ${branch} lands through ${opened.url}, opened now; it merges once its checks have run green` };
  }
  // No pull request: the push is a fast forward, so history stays flat.
  for (let attempt = 1; ; attempt++) {
    const landing = landingCommit(exec, cwd, branch, into, sha);
    if ("reason" in landing) return { kind: "left", reason: landing.reason };
    const undone = undoneChanges(exec, cwd, exec("git", ["rev-parse", `origin/${into}`], cwd).stdout.trim(), landing.sha, { head: sha });
    if (undone.length) return { kind: "left", reason: undoneReason(branch, into, undone) };
    // CODECAST_SHIP_PUSH tells the repository's pre-push hook this is the line's own landing, not a hand push.
    const push = exec("git", [...GIT_PUSH, "origin", `${landing.sha}:refs/heads/${into}`], cwd, { CODECAST_SHIP_PUSH: "1" });
    if (push.status === 0) {
      exec("git", [...GIT_PUSH, "origin", "--delete", branch], cwd);
      return { kind: "merged", sha: landing.sha, into, via: "push" };
    }
    // Another push reached the default branch after the fetch (a merge, a run's record commit): read it again.
    const said = (push.stderr || push.stdout).trim();
    if (attempt >= 3 || !/\[rejected\]|non-fast-forward|fetch first/i.test(said)) return { kind: "left", reason: `git push failed: ${said.split("\n")[0]}` };
    fetchOrigin(exec, cwd, [into], args.wait);
  }
}

const firstLine = (r: { stdout: string; stderr: string }) => (r.stderr || r.stdout).trim().split("\n")[0];

/** Why `into` lands only through a pull request: GitHub protects it, or whether it does cannot be read, which holds
 *  the push the same way. Null for a remote not on GitHub, which has no pull request to use, and for a branch GitHub
 *  leaves open to pushes. */
export function protectedOnGitHub(exec: Exec, cwd: string, into: string): string | null {
  const repo = /github\.com[:/]+([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(exec("git", ["remote", "get-url", "origin"], cwd).stdout.trim())?.[1];
  if (!repo) return null;
  const read = exec("gh", ["api", `repos/${repo}/branches/${encodeURIComponent(into)}`, "--jq", ".protected"], cwd);
  if (read.status !== 0) return `whether GitHub protects ${into} could not be read (${firstLine(read)}), so it lands only through a pull request`;
  return read.stdout.trim() === "false" ? null : `GitHub protects ${into}`;
}

/** The branch's open pull request into `into`, or null when it has none. */
function openPullRequestOf(exec: Exec, cwd: string, branch: string, into: string): { url: string | null } | { reason: string } {
  const list = exec("gh", ["pr", "list", "--head", branch, "--base", into, "--state", "open", "--json", "url", "--limit", "1"], cwd);
  if (list.status !== 0) return { reason: `gh pr list failed: ${firstLine(list)}` };
  try {
    return { url: (JSON.parse(list.stdout) as { url?: string }[])[0]?.url ?? null };
  } catch {
    return { reason: "gh pr list returned no JSON" };
  }
}

/** Opens the pull request a protected default branch takes, titled after the task, else the branch's last commit. */
function createPullRequest(exec: Exec, cwd: string, branch: string, into: string, title?: string): { url: string } | { reason: string } {
  const subject = title || exec("git", ["log", "-1", "--format=%s", `origin/${branch}`], cwd).stdout.trim() || branch;
  const body = `The line's merge step opened this pull request: GitHub protects ${into}, so ${branch} lands through a pull request and its checks rather than a push.`;
  const made = exec("gh", ["pr", "create", "--head", branch, "--base", into, "--title", subject, "--body", body], cwd);
  if (made.status !== 0) return { reason: `opening a pull request failed: ${firstLine(made)}` };
  const url = made.stdout.trim().split("\n").pop() ?? "";
  return /^https?:\/\//.test(url) ? { url } : { reason: `gh pr create named no pull request (${firstLine(made)})` };
}

export type Wait = (ms: number) => void;
export const sleepSync: Wait = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** git's refusal when another process in the same repository holds the ref it is updating. */
const REF_LOCK_BUSY = /cannot lock ref|\.lock': File exists/;

/**
 * Those of `shas` that this repository does not hold with all of their history: the ones left to fetch.
 *
 * Fetching a commit that is here already is slow in a partial clone, as every codecast host's checkout is. Git then
 * checks what is behind it, and where a commit below was fetched from another machine without its files, it reads every
 * object of every fetched pack to see whether they may be missing: over 400 s at 14,000 packs, and the landing's fetch
 * stops at 120 s (2026-12-31). It skips that for a commit it has just downloaded.
 */
export function notHeld(exec: Exec, cwd: string, shas: string[]): string[] {
  if (!shas.length) return [];
  const read = (...a: string[]) => { const r = exec("git", ["rev-list", ...a], cwd); return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : null; };
  const here = new Set(read("--no-walk=unsorted", "--ignore-missing", "--missing=allow-any", ...shas) ?? []);
  const held = shas.filter((sha) => here.has(sha));
  const behind = held.length ? read("--missing=print", ...held, "--not", "--remotes=origin") : [];
  return !behind || behind.some((l) => l.startsWith("?")) ? shas : shas.filter((sha) => !here.has(sha));
}

/** Of these branches, the ones a fetch is needed for: in a partial clone, one whose tip is here is only pointed at it. */
function pointHeld(exec: Exec, cwd: string, branches: string[]): string[] {
  const git = (...a: string[]) => exec("git", a, cwd);
  if (git("config", "--type=bool", "--get", "remote.origin.promisor").stdout.trim() !== "true") return branches;
  const tips = new Map(git("ls-remote", "origin", ...branches.map((b) => `refs/heads/${b}`)).stdout.split("\n").filter(Boolean)
    .map((l) => { const [sha, ref] = l.split(/\s+/); return [ref.slice("refs/heads/".length), sha] as const; }));
  const missing = new Set(notHeld(exec, cwd, [...new Set(tips.values())]));
  return branches.filter((b) => {
    const sha = tips.get(b);
    return !sha || missing.has(sha) || git("update-ref", `refs/remotes/origin/${b}`, sha).status !== 0;
  });
}

/** `git fetch origin <refs>` in `cwd`, for branches by name. A merge tree is a worktree of a checkout where every session fetches origin,
 *  and two fetches updating `refs/remotes/origin/<branch>` at once fail the loser on the ref's lock; that fetch is
 *  asked again after a short pause, so a station never fails a landing on another process's fetch. */
export function fetchOrigin(exec: Exec, cwd: string, refs: string[], wait: Wait = sleepSync, tries = 5): ReturnType<Exec> {
  refs = pointHeld(exec, cwd, refs);
  if (!refs.length) return { status: 0, stdout: "", stderr: "" };
  let r = exec("git", ["fetch", "origin", ...refs], cwd);
  for (let i = 1; i < tries && r.status !== 0 && REF_LOCK_BUSY.test(r.stderr); i++) {
    wait(250 * i);
    r = exec("git", ["fetch", "origin", ...refs], cwd);
  }
  return r;
}

/** The squash commit's body: each of the branch's own commits whole, as a `* ` bullet, the shape GitHub gives a
 *  squash, so every Codecast-Session trailer stays in the trailer block that ends its commit's bullet, where
 *  `cast blame` reads it (shared/blame splitSessionTrailer). A repository whose squash default is the PR's
 *  description would otherwise drop them all. Null when the branch's commits cannot be read, and gh writes its own. */
export function squashBody(exec: Exec, cwd: string, head: string, into: string): string | null {
  const log = exec("git", ["log", "--reverse", "--format=%B%x00", `origin/${into}..${head}`], cwd);
  if (log.status !== 0) return null;
  const messages = log.stdout.split("\0").map((m) => m.trim()).filter(Boolean);
  return messages.length ? messages.map((m) => `* ${m}`).join("\n\n") : null;
}

/** Whether GitHub says a pull request is merged. */
export function isMerged(exec: Exec, cwd: string, pr: string): boolean {
  try { return JSON.parse(exec("gh", ["pr", "view", pr, "--json", "state"], cwd).stdout)?.state === "MERGED"; } catch { return false; }
}

/** `gh pr merge --squash` pinned to the head that was checked (never --admin), and the sha that landed. A gh that
 *  exits non-zero may still have merged, so a failed merge is read again before it counts as one. Only origin's
 *  branch is deleted, and only while it still stands at the merged head: gh's --delete-branch also deletes the local
 *  branch, and gh 2.105 first removes any worktree that has it checked out, a person's or a session's own included
 *  (ct-99406). A branch already gone, or moved since, stays as it is. */
export function mergePullRequest(exec: Exec, cwd: string, args: { pr: string; branch: string; head: string; into: string; wait?: Wait }): { sha: string } | { reason: string } {
  const body = squashBody(exec, cwd, args.head, args.into);
  const merge = exec("gh", ["pr", "merge", args.pr, "--squash", "--match-head-commit", args.head, ...(body ? ["--body", body] : [])], cwd);
  if (merge.status !== 0) {
    if (!isMerged(exec, cwd, args.pr)) return { reason: `gh pr merge failed: ${firstLine(merge)}` };
  }
  const landed = landedSha(exec, cwd, args.pr, args.into, args.wait);
  if ("sha" in landed) exec("git", [...GIT_PUSH, `--force-with-lease=refs/heads/${args.branch}:${args.head}`, "origin", "--delete", args.branch], cwd);
  return landed;
}

const LANDED_TRIES = 6;
const LANDED_WAIT_MS = 2000;

/** The sha a merged pull request landed as: its merge commit, read back from GitHub and found on origin's `into`.
 *  GitHub's git replicas can trail its API for a moment after a merge, so it reads again for about ten seconds
 *  before it calls the merge missing. A pull request GitHub calls merged whose commit the default branch does not
 *  hold has landed nothing. */
export function landedSha(exec: Exec, cwd: string, pr: string, into: string, wait: Wait = sleepSync): { sha: string } | { reason: string } {
  for (let attempt = 1; ; attempt++) {
    let sha = "";
    try { sha = String(JSON.parse(exec("gh", ["pr", "view", pr, "--json", "mergeCommit"], cwd).stdout)?.mergeCommit?.oid ?? ""); } catch {}
    let reason = `gh says ${pr} is merged, but names no merge commit`;
    if (sha) {
      const fetch = fetchOrigin(exec, cwd, [into], wait);
      if (fetch.status !== 0) reason = `gh says ${pr} merged as ${sha.slice(0, 10)}, but origin/${into} could not be fetched to find it: ${firstLine(fetch)}`;
      else if (exec("git", ["merge-base", "--is-ancestor", sha, `origin/${into}`], cwd).status === 0) return { sha };
      else reason = `gh says ${pr} merged as ${sha.slice(0, 10)}, but origin/${into} does not hold that commit`;
    }
    if (attempt >= LANDED_TRIES) return { reason };
    wait(LANDED_WAIT_MS);
  }
}

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

/** The paths a `-z --name-only` lists, as they are: without -z git quotes a name with a letter outside ASCII. */
const paths = (text: string) => text.split("\0").map((p) => p.replace(/^\n+/, "")).filter(Boolean);

/** The fields of a `--raw` line, with a file missing on a side as an empty blob. */
const rawBlobs = (line: string) => line.split(" ").map((f) => (/^0{40,}$/.test(f) ? "" : f));

/** Every content a file has had in the history of a commit, by blob: what `undoneChanges` can find a file set back to.
 *  One git command reads the history, and later commits on it are added as they are asked about, so one reader serves
 *  a whole batch. Null when git could not list it, which rules nothing out. */
export function contentsHeld(exec: Exec, cwd: string): (at: string) => Set<string> | null {
  const held = new Set<string>(), read: string[] = [];
  return (at) => {
    if (read.includes(at)) return held;
    const r = exec("git", ["log", "-m", "--raw", "--no-abbrev", "--no-renames", "--format=", at, ...read.map((sha) => `^${sha}`)], cwd);
    if (r.status !== 0) return null;
    for (const m of r.stdout.matchAll(/^:\d+ \d+ ([0-9a-f]{40,}) ([0-9a-f]{40,}) /gm)) held.add(m[1]).add(m[2]);
    read.push(at);
    return held;
  };
}
/** Up to this many files, asking each its own history costs less than reading all of it. */
const FEW_FILES = 6;

/** The files `landing` would set back to their content from before one of the default branch's own recent changes
 *  to them, each with the change it undoes. A commit squashed onto the default branch's head over a tree built on an
 *  older default branch carries all the work that landed in between back out, as a fast forward that every other
 *  check passes: on Nov 10 one such commit undid nine commits on Union's main. Reads each touched file's last
 *  `depth` changes on the default branch, and stops after `most` files it would set back.
 *
 *  A file the landing deletes reads as missing, which is also what it was before the commit that created it, so a
 *  deliberate deletion of any file with fewer than `depth` changes looked like undoing its creation (ct-98089: Union's
 *  ct-97881 replaced two files with one and was refused). A stale tree drops main's new files the same way, but it
 *  sets main's other recent changes back with them. So a deletion passes as the change's own when the branch's own
 *  commits, from where `head` left `onto`, deleted the file and the landing sets nothing else back. A file set back to
 *  before a commit the branch's own commits revert (branchReverts) is the branch's own too, and so is a generated
 *  Convex api that only lost the lines of modules the branch deleted (ownApiFiles).
 *
 *  A file with content the default branch never held sets nothing back, so its history is not asked for (`held`): at
 *  about 0.2 s a file, that held the line eight minutes for a batch of six (2026-12-30). */
export function undoneChanges(exec: Exec, cwd: string, onto: string, landing: string, opts: { head?: string; depth?: number; most?: number; held?: ReturnType<typeof contentsHeld> } = {}): Array<{ file: string; commit: string }> {
  const { head = landing, depth = 8, most = 5 } = opts;
  const git = (...args: string[]) => exec("git", args, cwd);
  // `rev:path` reads the path from the repository's top, wherever in it the step runs; a missing file reads empty.
  const blob = (rev: string, file: string) => { const r = git("rev-parse", "--verify", "-q", `${rev}:${file}`); return r.status === 0 ? r.stdout.trim() : ""; };
  // One git command for every touched file, and one for each file's history with what it held before each change. Asked
  // blob by blob, a batch of 24 took 1,450 of them and a loaded machine held the line ten minutes before it asked CI (2026-12-30).
  const raw = ["--raw", "--no-abbrev", "--no-renames"];
  const setBack: Array<{ file: string; commit: string }> = [];
  const dropped: Array<{ file: string; commit: string }> = [];
  const reverted = branchReverts(git, onto, head);
  const touched = git("diff", ...raw, "-z", onto, landing).stdout.split("\0");
  const held = touched.length / 2 > FEW_FILES ? (opts.held ?? contentsHeld(exec, cwd))(onto) : null;
  for (let i = 0; i + 1 < touched.length; i += 2) {
    const file = touched[i + 1], [, , was, now] = rawBlobs(touched[i]);
    if (now === was || (now && held && !held.has(now))) continue;
    // What `--raw` calls missing may be a directory where the file was: `blob` reads that apart from nothing at all.
    const mine = now || blob(landing, file);
    const changes: string[] = [], before: string[] = [];
    for (const entry of git("log", "-z", "--format=%x01%H", ...raw, "-n", String(depth), onto, "--", `:(top,literal)${file}`).stdout.split("\x01").slice(1)) {
      const [commit, ...rest] = entry.split("\0");
      // The path also takes in what lay under it while it was a directory, so only the file's own line counts. A merge
      // has none: git names no side of it, and told to (--diff-merges) it lists merges that changed nothing here too.
      const own = rest.indexOf(file);
      if (own > 0) before[changes.length] = rawBlobs(rest[own - 1].trim())[2];
      changes.push(commit);
    }
    const at = changes.findIndex((c, n) => (before[n] || blob(`${c}^`, file)) === mine);
    if (at < 0) continue;
    // Setting the file back undoes that commit and every newer change main made to it, so the branch must revert
    // each of them. The newest one it does not revert is named otherwise.
    const commit = reverted.has(changes[at]) ? changes.slice(0, at).find((c) => !reverted.has(c)) : changes[at];
    if (!commit) continue;
    (mine ? setBack : dropped).push({ file, commit });
    if (setBack.length >= most) break;
  }
  if (!setBack.length && !dropped.length) return [];
  const deleted = branchDeletions(git, onto, head);
  const own = ownApiFiles(git, onto, landing, setBack.map((s) => s.file), deleted);
  if (setBack.some((s) => !own.has(s.file))) return [...setBack, ...dropped].slice(0, most);
  return dropped.filter((d) => !deleted.has(d.file)).slice(0, most);
}

/** What a change that would set main's work back is told, or null when it sets nothing back: said by Rebase before the
 *  change joins the landing line (`cast flow set-back`), and by Land against the main it lands on. A change that means
 *  to undo a commit of main's gets through by naming it (branchReverts). */
export function setBackLine(exec: Exec, cwd: string, o: { branch: string; into: string; onto: string; tip: string }): string | null {
  const undone = undoneChanges(exec, cwd, o.onto, o.tip);
  if (!undone.length) return null;
  const theirs = undone.map((u) => `${u.file} from ${exec("git", ["log", "-1", "--format=%h %s", u.commit], cwd).stdout.trim()}`);
  const reverts = [...new Set(undone.map((u) => `This reverts commit ${u.commit}.`))];
  return `${o.branch} would set back what ${o.into} changed after it was built: ${theirs.join("; ")}; rebuild the change on ${o.into}, or, where undoing it is the point, say so in one of the change's commit messages: ${reverts.join(" ")}`;
}

/** The commits the branch's own commits revert on purpose, from where `head` left `onto`: `git revert` names each in
 *  its message ("This reverts commit <sha>."). Setting a file back to before one of them is the branch's point, not a
 *  stale tree, so the guard lets the undoing through while the branch reverts every change main made to the file from
 *  that commit on, and still reads every other file. */
function branchReverts(git: (...args: string[]) => ReturnType<Exec>, onto: string, head: string): Set<string> {
  const base = git("merge-base", onto, head).stdout.trim();
  if (!base) return new Set();
  return new Set([...git("log", "--format=%B", `${base}..${head}`).stdout.matchAll(/This reverts commit ([0-9a-f]{40})/g)].map((m) => m[1]));
}

/** The files the branch's own commits deleted, from where `head` left `onto`: a branch built before a file existed
 *  never deleted it, however its tree reads. */
function branchDeletions(git: (...args: string[]) => ReturnType<Exec>, onto: string, head: string): Set<string> {
  const base = git("merge-base", onto, head).stdout.trim();
  if (!base) return new Set();
  return new Set(paths(git("log", "-z", "--format=", "--name-only", "--no-renames", "--diff-filter=D", `${base}..${head}`).stdout));
}

const CONVEX_API = /(^|\/)_generated\/api\.d\.ts$/;

/** Those of `files` that are Convex's generated `api.d.ts` and differ from `onto` only by the lines of modules the
 *  branch deleted: deleting a module that landed recently returns the file to its exact earlier content (ct-116574).
 *
 *  A branch squashed over a stale tree also reads as deleting what main added since, so none counts unless the tree
 *  is shown to hold main as of the newest file the landing deletes: something main changed in the commit that added
 *  that file, or after it, is still as main has it. */
function ownApiFiles(git: (...args: string[]) => ReturnType<Exec>, onto: string, landing: string, files: string[], deleted: Set<string>): Set<string> {
  const apis = files.filter((f) => CONVEX_API.test(f));
  if (!apis.length) return new Set();
  const changed = (from: string, to: string, ...only: string[]) => paths(git("diff", "-z", "--name-only", "--no-renames", ...only, from, to).stdout);
  const gone = changed(onto, landing, "--diff-filter=D");
  if (!gone.length || gone.some((f) => !deleted.has(f))) return new Set();
  const added = git("log", "--format=%H", "-n", "1", "--no-renames", "--diff-filter=A", onto, "--", ...gone.map((f) => `:(top,literal)${f}`)).stdout.trim();
  const landed = new Set(changed(onto, landing));
  if (!added || !changed(`${added}^`, onto).some((f) => !landed.has(f))) return new Set();
  return new Set(apis.filter((f) => git("show", `${landing}:${f}`).stdout === withoutModules(git("show", `${onto}:${f}`).stdout, f, gone)));
}

/** A generated Convex api (`text`, at `file`) without the import and the entry of each module in `gone`. */
function withoutModules(text: string, file: string, gone: string[]): string {
  const root = file.replace(CONVEX_API, "$1");
  const modules = new Set(gone.map((f) => f.replace(/\.[jt]sx?$/, "")));
  const names = new Set([...text.matchAll(/^import type \* as (\w+) from "\.\.\/(.+)\.js";$/gm)].filter((m) => modules.has(root + m[2])).map((m) => m[1]));
  return text.split("\n").filter((l) => !names.has(/^import type \* as (\w+) from |^  \S+: typeof (\w+);$/.exec(l)?.slice(1).find(Boolean) ?? "")).join("\n");
}

const undoneReason = (branch: string, into: string, undone: Array<{ file: string; commit: string }>) =>
  `${branch} would undo changes ${into} made after it was built (${undone.map((u) => `${u.file} from ${u.commit.slice(0, 10)}`).join(", ")}); build it again on ${into} first`;

/** What lands on the default branch for the branch head `head`: the head itself when it already contains the default
 *  branch. When the default branch has moved on since they parted, and changed none of the files the branch touches
 *  (what the line's Up to date step calls fresh, so the change a person approved is the change that lands), the
 *  branch's own commits replayed on top, each keeping its author, date and message (its Codecast-Session trailer
 *  included), as a rebase would. A branch whose commits do not replay (the default branch took part of the change in
 *  another form, and the branch's merges of it reconcile the two) lands as one commit of the two merged, its commits'
 *  messages listed as a squash merge lists them. A branch whose files the default branch also changed is left, to be
 *  built again on it. */
function landingCommit(exec: Exec, cwd: string, branch: string, into: string, head: string): { sha: string } | { reason: string } {
  const git = (...args: string[]) => exec("git", args, cwd);
  const onto = git("rev-parse", `origin/${into}`).stdout.trim();
  if (!onto) return { reason: `no branch ${into} on origin` };
  if (git("merge-base", "--is-ancestor", onto, head).status === 0) return { sha: head };
  const base = git("merge-base", onto, head).stdout.trim();
  if (!base) return { reason: `${branch} shares no history with ${into}` };
  // Paths from the repository's top, wherever in it the step runs (a line's checkout can be a subdirectory).
  const touched = lines(git("diff", "--name-only", base, head).stdout);
  const clash = touched.length ? lines(git("diff", "--name-only", base, onto, "--", ...touched.map((f) => `:(top,literal)${f}`)).stdout) : [];
  if (clash.length) return { reason: `${branch} is behind ${into}, which changed files it touches (${clash.slice(0, 5).join(", ")}${clash.length > 5 ? ", ..." : ""}); build it again on ${into} first` };
  const merge = git("merge-tree", "--write-tree", onto, head);
  if (merge.status !== 0) return { reason: `${branch} does not merge cleanly onto ${into}` };
  const merged = lines(merge.stdout)[0];
  const own = lines(git("rev-list", "--reverse", "--no-merges", `${base}..${head}`).stdout).map((commit) => {
    const [name, email, date, message = ""] = git("show", "-s", "--format=%an%x00%ae%x00%ad%x00%B", "--date=raw", commit).stdout.split("\0");
    return { commit, message: message.trimEnd(), env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date } };
  });
  if (!own.length) return { reason: `${branch} has no commits of its own to land` };
  const make = (tree: string, parent: string, c: { message: string; env: Record<string, string> }) => {
    const made = exec("git", ["commit-tree", tree, "-p", parent, "-m", c.message], cwd, c.env);
    return made.status === 0 ? made.stdout.trim() : null;
  };
  let tip: string | null = onto;
  for (const c of own) {
    const tree = git("merge-tree", "--write-tree", `--merge-base=${c.commit}^`, tip, c.commit);
    tip = tree.status === 0 ? make(lines(tree.stdout)[0], tip, c) : null;
    if (!tip) break;
  }
  if (tip && git("rev-parse", `${tip}^{tree}`).stdout.trim() === merged) return { sha: tip };
  const lead = [...own].reverse().find((c) => /^fix\b/.test(c.message)) ?? own[own.length - 1];
  const squash = make(merged, onto, { env: lead.env, message: `${lead.message.split("\n")[0]}\n\n${own.map((c) => `* ${c.message}`).join("\n\n")}` });
  return squash ? { sha: squash } : { reason: `${branch} could not be committed onto ${into}` };
}

/** The whole step, from the allowance to the record. `post` is the CLI's
 *  authenticated call; `session` is who the step's comment signs as (the
 *  caller's own session, else its run's), never the person behind the token. */
export async function runMergeStep(
  args: { cwd: string; run_id: string; branch: string; into: string; task?: string; session?: string; post: (path: string, body: Record<string, unknown>) => Promise<any>; exec?: Exec; log?: (line: string) => void },
): Promise<{ outcome: MergeOutcome; check: MergeCheck | null; recorded: any | null }> {
  const out = await mergeStep(args);
  // The person said Ship and the change is not on the default branch: the
  // task says so as a blocker, where they look, with what is left to land.
  const task = args.task ?? out.check?.task?.short_id;
  if (out.outcome.kind === "left" && task) {
    const text = `Merge left to a person: ${out.outcome.reason}. ${args.branch} is not on ${args.into}; land it by hand.`;
    try { await args.post("/cli/work/comment", { short_id: task, comment_type: "blocker", text, ...(args.session ? { conversation_id: args.session } : {}) }); } catch {}
  }
  return out;
}

async function mergeStep(
  args: Parameters<typeof runMergeStep>[0],
): Promise<{ outcome: MergeOutcome; check: MergeCheck | null; recorded: any | null }> {
  const log = args.log ?? (() => {});
  let check: MergeCheck | null = null;
  try {
    check = (await args.post("/cli/line/merge/check", { run_id: args.run_id })) as MergeCheck;
  } catch (err: any) {
    const reason = `could not read the merge allowance: ${err?.message ?? String(err)}`;
    log(`merge left to a person: ${reason}`);
    return { outcome: { kind: "left", reason }, check: null, recorded: null };
  }
  if (!check.allowed) {
    log(`merge left to a person: ${check.reason}`);
    return { outcome: { kind: "left", reason: check.reason ?? "not allowed" }, check, recorded: null };
  }
  const held = await beforeMergeSteps(args.exec ?? defaultExec, args.cwd, args.branch, args.into);
  if (held) {
    log(`merge left to a person: ${held}`);
    return { outcome: { kind: "left", reason: held }, check, recorded: null };
  }
  // Asked again of the head that lands: a Ship covers what its card showed, and a Drop waits once this says yes.
  const { askLanding, confirmInGit, postWithHead, takeLandingBack, uncoveredShip } = await import("./workflow/landingAsk.js");
  const exec = args.exec ?? defaultExec;
  const head = exec("git", ["rev-parse", `origin/${args.branch}`], args.cwd).stdout.trim();
  let refused: string | null = null, mark: number | undefined;
  try {
    check = (await postWithHead(args.post, "/cli/line/merge/check", { run_id: args.run_id }, head)) as MergeCheck;
    refused = !check.allowed ? check.reason ?? "not allowed" : uncoveredShip(exec, args.cwd, args.into, check.authorized?.shown, head);
    if (!refused) ({ no: refused, mark } = await askLanding(args.post, args.run_id, head, confirmInGit(exec, args.cwd, args.into, head)));
  } catch (err: any) { refused = err?.message ?? String(err); }
  if (refused) {
    log(`merge left to a person: ${refused}`);
    return { outcome: { kind: "left", reason: refused }, check, recorded: null };
  }
  const outcome = mergeBranch({ cwd: args.cwd, branch: args.branch, into: args.into, pr_url: check.task?.pr_url ?? null, title: check.task?.title, expected: head, exec: args.exec });
  if (outcome.kind === "left") {
    await takeLandingBack(args.post, args.run_id, head, mark);
    log(`merge left to a person: ${outcome.reason}`);
    return { outcome, check, recorded: null };
  }
  const pr_url = outcome.pr_url ?? check.task?.pr_url;
  const recorded = await args.post("/cli/line/merge/record", { run_id: args.run_id, sha: outcome.sha, branch: args.branch, into: outcome.into, ...(pr_url ? { pr_url } : {}) });
  log(`merged ${args.branch} into ${outcome.into} at ${outcome.sha.slice(0, 10)} (${recorded.used} of ${recorded.limit} today)`);
  return { outcome, check, recorded };
}

/** Why the line may not merge this branch itself, or null. The default branch's own workspace.toml can name steps
 *  that must run before a change lands (a backend deploy ahead of the web build a push starts): this merge runs
 *  none of them, so a change those steps cover goes through the change flow's Merge, which does. Fails closed: a
 *  profile or diff it cannot read holds the merge. */
async function beforeMergeSteps(exec: Exec, cwd: string, branch: string, into: string): Promise<string | null> {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { shipSpec, deploysFor } = await import("./land/shipCheckout.js");
  const fetch = fetchOrigin(exec, cwd, [branch, into]);
  if (fetch.status !== 0) return `git fetch failed: ${firstLine(fetch)}`;
  const toml = exec("git", ["show", `origin/${into}:.codecast/workspace.toml`], cwd);
  if (toml.status !== 0) return null; // no workspace profile on the default branch: no before-merge steps
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "line-merge-profile-"));
  try {
    fs.mkdirSync(path.join(dir, ".codecast"));
    fs.writeFileSync(path.join(dir, ".codecast", "workspace.toml"), toml.stdout);
    let steps;
    try { steps = shipSpec(dir).deploy.filter((s) => s.stage === "before_push"); } catch (err: any) { return `could not read the default branch's ship steps: ${err?.message ?? String(err)}`; }
    if (!steps.length) return null;
    const diff = exec("git", ["diff", "--name-only", `origin/${into}...origin/${branch}`], cwd);
    if (diff.status !== 0) return `could not list the change's files: ${firstLine(diff)}`;
    const due = deploysFor(steps, diff.stdout.split("\n").filter(Boolean));
    if (!due.length) return null;
    return `${due.map((s) => s.name).join(", ")} must run before this change lands, and a line merge runs none; ship it through the change flow (cast flow run change --branch ${branch})`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
