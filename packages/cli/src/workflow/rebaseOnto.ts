// Land's rebase of the change onto the default branch in its own tree (mergeStation.ts): a conflict only in files a
// generator writes takes the default branch's side for its generators to write anew; any other conflict is aborted.
import * as fs from "node:fs";
import * as path from "node:path";
import { fetchOrigin, type Exec, type Wait } from "../lineMerge.js";
import { generatorsFor, readGenerators, type Generator } from "./generatedFiles";
import { mergeTree } from "./gitMergeTree";
import { carryCommits, identityOf } from "./landBatch";

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const tail = (text: string) => lines(text).slice(-5).join(" | ");

/** `head`'s own commits past `onto`, oldest first, without those whose patch `onto` holds already, which a rebase drops. */
const ownCommits = (exec: Exec, at: string, onto: string, head: string) => lines(exec("git", ["rev-list", "--reverse", "--topo-order", "--no-merges", "--cherry-pick", "--right-only", `${onto}...${head}`], at).stdout);

/** The files `head` and `onto` conflict in when `head` goes on neither way rebaseOnto has, whole or commit by commit; []
 *  when one of them works, or when they meet only in generated files. Read from objects alone: no tree is made and
 *  nothing is checked out. */
function clashes(exec: Exec, at: string, onto: string, head: string, generators: Generator[]): string[] {
  const merged = mergeTree(exec, at, onto, head);
  if (!merged || !merged.conflicts.length || generatorsFor(generators, merged.conflicts)) return [];
  const replayed = carryCommits(exec, at, onto, ownCommits(exec, at, onto, head));
  return !("conflicts" in replayed) || generatorsFor(generators, replayed.conflicts) ? [] : merged.conflicts;
}

/** Why a change does not go onto the default branch, with the default branch's commits that touched the same files. */
export function conflictLine(exec: Exec, at: string, o: { branch: string; into: string; head: string; onto: string; files: string[] }): string {
  const was = exec("git", ["merge-base", o.head, o.onto], at).stdout.trim();
  const theirs = lines(exec("git", ["log", "--format=%h %s", "-n", "5", `${was}..${o.onto}`, "--", ...o.files.map((f) => `:(literal)${f}`)], at).stdout);
  return `${o.branch} conflicts with ${o.into} in ${o.files.join(", ")}; ${o.into}'s commits that touched them: ${theirs.join("; ")}`;
}

/**
 * That line when `head` cannot go onto origin's `into` as it stands, else null (also when git cannot say: the rebase
 * decides then). A landing asks before it joins the line and once it has its turn, before it makes a tree: on
 * 2026-12-29 two waited over an hour each, held the turn for 34 and 16 minutes to make their trees, and then conflicted.
 */
export function conflictBeforeTree(exec: Exec, repo: string, o: { branch: string; into: string; head: string }, wait?: Wait): string | null {
  if (fetchOrigin(exec, repo, [o.into], wait).status !== 0) return null;
  const onto = exec("git", ["rev-parse", `origin/${o.into}`], repo).stdout.trim();
  const files = onto ? clashes(exec, repo, onto, o.head, readGenerators(exec, repo, onto).generators) : [];
  return files.length ? conflictLine(exec, repo, { ...o, onto, files }) : null;
}

/** HEAD's own commits as one on `onto`, when they do not replay one by one but the whole merges clean (`onto` took part of
 *  the change in another form, or a later commit of it settles what an earlier one conflicts in); else null. */
function asOneCommit(exec: Exec, at: string, onto: string): string | null {
  const git = (...a: string[]) => exec("git", a, at);
  const merged = mergeTree(exec, at, onto, "HEAD");
  const own = ownCommits(exec, at, onto, "HEAD");
  if (!merged || merged.conflicts.length || !own.length) return null;
  const messages = own.map((c) => git("log", "-1", "--format=%B", c).stdout.trimEnd());
  // The last commit's author and committer, dates included: the same change on the same `onto` is the same sha again.
  const ident = identityOf(exec, at, "HEAD");
  const text = own.length === 1 ? messages[0]! : `${messages.at(-1)!.split("\n")[0]}\n\n${messages.map((m) => `* ${m}`).join("\n\n")}`;
  if (!ident) return null;
  const made = exec("git", ["commit-tree", merged.tree, "-p", onto, "-m", text], at, ident);
  return made.status === 0 ? made.stdout.trim() : null;
}

/** Rebase the tree's HEAD onto `onto`. A stop whose conflicts are all files `generators` write takes `onto`'s side of
 *  them and goes on (`taken` names them, for their generators to write anew). Any other conflict is aborted: the change
 *  goes on as one commit where the whole merges clean (asOneCommit), else the tree is left as it was. */
export function rebaseOnto(exec: Exec, at: string, repo: string, onto: string, generators: Generator[]): { sha: string; taken: string[] } | { conflicted: string[] } | { reason: string } {
  const git = (...a: string[]) => exec("git", a, at);
  const taken = new Set<string>();
  if (git("merge-base", "--is-ancestor", onto, "HEAD").status !== 0) {
    const blocked = clearUntrackedBlockers(exec, at, repo, onto);
    if (blocked) return { reason: blocked };
    const same = rebasedSame(exec, at, onto);
    if (same && git("checkout", "-q", "--detach", same).status === 0) return { sha: same, taken: [] };
    for (let step = git("rebase", "-q", onto), stops = 0; step.status !== 0; stops++) {
      const conflicted = lines(git("diff", "--name-only", "--diff-filter=U").stdout);
      // A stop that comes back however often it is resolved is no rebase going forward.
      if (!conflicted.length || !generatorsFor(generators, conflicted) || stops > 1000) {
        git("rebase", "--abort");
        const one = conflicted.length ? asOneCommit(exec, at, onto) : null;
        if (one && git("checkout", "-q", "--detach", one).status === 0) return { sha: one, taken: [] };
        return conflicted.length ? { conflicted } : { reason: `git rebase failed: ${tail(step.stderr || step.stdout)}` };
      }
      // In a rebase "ours" is the branch being rebased onto; a file that side deleted stays deleted.
      for (const f of conflicted) {
        if (git("cat-file", "-e", `:2:${f}`).status === 0) {
          git("checkout", "--ours", "--", `:(literal)${f}`);
          git("add", "--", `:(literal)${f}`);
        } else {
          git("rm", "-q", "-f", "--", `:(literal)${f}`);
        }
        taken.add(f);
      }
      // A commit left with nothing of its own once main's side is taken is dropped.
      step = git("diff", "--cached", "--quiet").status === 0 ? git("rebase", "--skip") : git("-c", "core.editor=true", "rebase", "--continue");
    }
  }
  return { sha: git("rev-parse", "HEAD").stdout.trim(), taken: [...taken] };
}

/** HEAD's own commits on `onto` as commits that come out the same each time (carryCommits), where `git rebase` dates them
 *  anew: a turn at the lease that comes back to the same `onto`, or to the stack a batch had it in, meets the commit CI
 *  already judged (ct-117060). Null leaves it to git: a merge among them, a conflict, or a commit `onto` holds already,
 *  which a rebase drops. */
function rebasedSame(exec: Exec, at: string, onto: string): string | null {
  const revs = (...a: string[]) => lines(exec("git", ["rev-list", "--reverse", "--topo-order", ...a], at).stdout);
  const own = revs(`${onto}..HEAD`);
  if (!own.length || revs("--no-merges", "--cherry-pick", "--right-only", `${onto}...HEAD`).length !== own.length) return null;
  const carried = carryCommits(exec, at, onto, own);
  return "tip" in carried && !carried.emptied ? carried.tip : null;
}

/** An untracked file where `onto` tracks the same path stops a rebase ("untracked working tree files would be
 *  overwritten"). One holding exactly `onto`'s bytes is a copy of what lands anyway, so it is removed; any other is
 *  named, with the fix, rather than left to an unexplained failed rebase (ct-102042). The tree is the station's own
 *  and goes when the merge stops; an untracked file in it was copied from the main checkout (`repo`) as the tree was
 *  made, and every later merge copies it again, so the fix is made there. */
function clearUntrackedBlockers(exec: Exec, at: string, repo: string, onto: string): string | null {
  const git = (...a: string[]) => exec("git", a, at);
  const untracked = git("ls-files", "-z", "--others", "--exclude-standard").stdout.split("\0").filter(Boolean);
  if (!untracked.length) return null;
  const incoming = new Set(git("ls-tree", "-r", "-z", "--name-only", onto).stdout.split("\0"));
  const differing: string[] = [];
  for (const f of untracked.filter((f) => incoming.has(f))) {
    const theirs = git("rev-parse", `${onto}:${f}`).stdout.trim();
    const ours = git("hash-object", "--", f).stdout.trim();
    if (ours && ours === theirs) fs.rmSync(path.join(at, f));
    else differing.push(f);
  }
  if (!differing.length) return null;
  const one = differing.length === 1;
  const listed = differing.slice(0, 5).join(", ") + (differing.length > 5 ? ` and ${differing.length - 5} more` : "");
  return `untracked ${one ? "file" : "files"} ${listed} in ${repo} ${one ? "differs" : "differ"} from the default branch's tracked ${one ? "copy" : "copies"}, and every merge worktree copies ${one ? "it" : "them"} from there: commit, remove or move ${one ? "it" : "them"} in ${repo}, then merge again`;
}
