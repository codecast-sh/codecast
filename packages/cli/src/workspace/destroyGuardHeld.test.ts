// `cast ws destroy` after a hold, or beside a held tree of the same repository: origin is not pruned before the names of
// its deleted branches are saved (goneNames.ts), and not fetched at all while the repository is held. Throwaway
// repositories, real git, the real destroy. No fetch may prune now (gitFetch.ts `pruning`): the tests of a prune allow it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { pruning } from "../gitFetch.js";
import { ownReservationIs } from "../test-helpers/ownReservation.js";
import { acquireWorkspace, destroyWorkspace } from "./lifecycle.js";
import { DestroyRefused, fetchRemotes, reapDestroyed } from "./destroyGuard.js";
import { GONE_REFS, resetGoneNamesState } from "./goneNames.js";
import { noteHoldsListed, noteHoldSeen, resetOwnReservationState } from "./ownReservation.js";
import { treePolicyFile } from "./treePolicy.js";

let base: string, repoRoot: string, remote: string, savedDir: string | undefined, savedPath: string | undefined;
const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const git = (...args: string[]) => run(repoRoot, ...args);
const worktrees = () => path.join(repoRoot, ".codecast", "worktrees");
const trash = () => fs.readdirSync(worktrees()).filter((n) => n.startsWith("_trash-")).map((n) => path.join(worktrees(), n));
const make = async (name: string) => (await acquireWorkspace(repoRoot, name, { skipSetup: true, skipHooks: true, skipPool: true })).workspace.path;
const quiet = { processes: async () => [] };
const refusal = async (name: string) => {
  const err = await destroyWorkspace(repoRoot, name, quiet).then(() => null, (e) => e);
  expect(err).toBeInstanceOf(DestroyRefused);
  return (err as DestroyRefused).message;
};
const hold = (list: unknown = { hold: { host: "records are being kept" } }) => fs.writeFileSync(treePolicyFile(), JSON.stringify(list));
const unhold = () => hold({ archive: { on: false, idle_days: 3 }, hold: { host: false, paths: [] } });
/** The daemon's pass records the hold, then it is lifted. */
const heldAndLifted = async () => { hold(); await noteHoldsListed({ log: () => {}, refreshReservation: async () => {} }); };
const originNames = () => git("for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/").split("\n").filter((n) => n && n !== "origin/HEAD" && n !== "origin").sort();
const gone = () => git("for-each-ref", "--format=%(refname) %(objectname)", GONE_REFS).split("\n").filter(Boolean);

/** A branch with a file of its own on origin, held by no local branch; returns its commit. */
function onOriginOnly(name: string): string {
  git("checkout", "-q", "-b", name);
  fs.writeFileSync(path.join(repoRoot, `${name}.txt`), `${name}\n`);
  git("add", `${name}.txt`);
  git("commit", "-qm", `only on ${name}`);
  const sha = git("rev-parse", "HEAD");
  git("push", "-q", "origin", name);
  git("checkout", "-q", "main");
  git("branch", "-q", "-D", name);
  return sha;
}
const dropOnOrigin = (name: string) => run(remote, "update-ref", "-d", `refs/heads/${name}`);

/** A git in front of the real one: what it asks of origin is counted, and `fetch` / `ls-remote` may do more. */
function gitInFront(more: { lsRemote?: string; fetch?: string } = {}): { asked: () => string[] } {
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
  const calls = path.join(base, "calls");
  fs.writeFileSync(calls, "");
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
case " $* " in
  *" ls-remote "*) echo ls-remote >> "${calls}"; "${real}" "$@"; c=$?; ${more.lsRemote ?? ":"}; exit $c ;;
  *" fetch "*) echo fetch >> "${calls}"; "${real}" "$@"; c=$?; ${more.fetch ?? ":"}; exit $c ;;
esac
exec "${real}" "$@"
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;
  return { asked: () => fs.readFileSync(calls, "utf-8").split("\n").filter(Boolean) };
}

beforeEach(() => {
  pruning.allowed = true;
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-guard-held-")));
  repoRoot = path.join(base, "repo");
  remote = path.join(base, "remote.git");
  savedDir = process.env.CODECAST_DIR;
  savedPath = process.env.PATH;
  process.env.CODECAST_DIR = path.join(base, "host-state");
  fs.mkdirSync(process.env.CODECAST_DIR);
  resetOwnReservationState();
  resetGoneNamesState();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", repoRoot]);
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), ".codecast/\n");
  fs.writeFileSync(path.join(repoRoot, "README.md"), "test\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  git("remote", "set-head", "origin", "main");
});

afterEach(() => {
  pruning.allowed = false;
  process.env.PATH = savedPath;
  fs.rmSync(base, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = savedDir;
});

test("a destroy right after a hold saves the name first, and a tree only that name held is refused as unpushed", async () => {
  const sha = onOriginOnly("feat");
  const tree = await make("a");
  run(tree, "checkout", "-q", "--detach", sha);
  await heldAndLifted();
  dropOnOrigin("feat");
  unhold();
  expect(await refusal("a")).toContain("on no remote");
  expect(gone()).toEqual([`${GONE_REFS}feat/${sha.slice(0, 12)} ${sha}`]);
  expect(originNames()).toEqual(["origin/main"]);
  expect(fs.existsSync(tree)).toBe(true);
}, 60_000);

test("a name that cannot be saved: refused, the name still there, nothing pruned, the tree still stands", async () => {
  onOriginOnly("feat");
  const tree = await make("a");
  await heldAndLifted();
  dropOnOrigin("feat");
  unhold();
  // A ref where the stored name's folder must go.
  git("update-ref", `${GONE_REFS}feat`, git("rev-parse", "HEAD"));
  expect(await refusal("a")).toContain("not saved yet");
  expect(originNames()).toEqual(["origin/feat", "origin/main"]);
  expect(fs.existsSync(tree)).toBe(true);
}, 60_000);

test("a path held on worktree a: destroying worktree b of the same repository is refused, and prunes nothing", async () => {
  onOriginOnly("feat");
  const a = await make("a");
  await make("b");
  hold({ hold: { paths: [a] } });
  dropOnOrigin("feat");
  expect(await refusal("b")).toContain("because this repository is held");
  expect(originNames()).toEqual(["origin/feat", "origin/main"]);
}, 60_000);

test("a machine kept for its records fetches nothing", async () => {
  ownReservationIs("records, until further notice");
  const { asked } = gitInFront();
  expect(await fetchRemotes(repoRoot)).toContain("because this repository is held");
  expect(asked()).toEqual([]);
}, 60_000);

test("never held: one fetch, and nothing asked for a save", async () => {
  onOriginOnly("feat");
  await make("a");
  dropOnOrigin("feat");
  const { asked } = gitInFront();
  await destroyWorkspace(repoRoot, "a", quiet);
  // Then each of the destroy's two checks asks origin what it has now.
  expect(asked()).toEqual(["fetch", "ls-remote", "ls-remote"]);
  expect(originNames()).toEqual(["origin/main"]);
  expect(gone()).toEqual([]);
}, 60_000);

test("a fetch past its limit still stores a name that went between origin's answer and the prune", async () => {
  const sha = onOriginOnly("late");
  noteHoldSeen("held", path.join(repoRoot, ".git"));
  // Origin drops the branch right after answering, and the fetch prunes and then hangs past its limit.
  gitInFront({ lsRemote: `"$(command -v git)" -C "${remote}" update-ref -d refs/heads/late`, fetch: "exec sleep 30" });
  expect(await fetchRemotes(repoRoot, { limitMs: 1_500 })).toContain("timed out");
  await pollUntil(() => gone().length > 0, "the late name stored", { ms: 30_000 });
  expect(gone()).toEqual([`${GONE_REFS}late/${sha.slice(0, 12)} ${sha}`]);
}, 60_000);

test("the recheck of a destroyed tree asks no remote", async () => {
  await make("a");
  await destroyWorkspace(repoRoot, "a", quiet);
  const { asked } = gitInFront();
  const told: string[] = [];
  expect(await reapDestroyed(trash()[0]!, { tell: async (_m, body) => { told.push(body); return ""; }, ...quiet })).toEqual({ deleted: true });
  expect(asked()).toEqual([]);
}, 60_000);

test("while no fetch may prune: the names of a hold are still saved first, a save that fails still refuses, and nothing is pruned", async () => {
  pruning.allowed = false;
  const sha = onOriginOnly("feat");
  const tree = await make("a");
  await heldAndLifted();
  dropOnOrigin("feat");
  unhold();
  git("update-ref", `${GONE_REFS}feat`, git("rev-parse", "HEAD"));
  expect(await refusal("a")).toContain("not saved yet");
  git("update-ref", "-d", `${GONE_REFS}feat`);
  await destroyWorkspace(repoRoot, "a", quiet);
  expect(fs.existsSync(tree)).toBe(false);
  expect(gone()).toEqual([`${GONE_REFS}feat/${sha.slice(0, 12)} ${sha}`]);
  expect(originNames()).toEqual(["origin/feat", "origin/main"]);
}, 60_000);

test("a held repository refuses a destroy even when the remote has every commit, also while no fetch may prune", async () => {
  pruning.allowed = false;
  const sha = onOriginOnly("feat");
  const tree = await make("a");
  run(tree, "checkout", "-q", "--detach", sha);
  const { asked } = gitInFront();
  for (const set of [() => hold({ hold: { paths: [repoRoot] } }), () => { unhold(); ownReservationIs("records, until further notice"); }]) {
    set();
    expect(await fetchRemotes(repoRoot)).toContain("because this repository is held");
    expect(asked()).toEqual([]);
  }
  expect(await refusal("a")).toContain("because this repository is held");
  expect(fs.existsSync(tree)).toBe(true);
}, 60_000);

test("a person's destroy goes on where the reservation was never read", async () => {
  await make("a");
  ownReservationIs("unread");
  await destroyWorkspace(repoRoot, "a", quiet);
  expect(trash()).toHaveLength(1);
}, 60_000);
