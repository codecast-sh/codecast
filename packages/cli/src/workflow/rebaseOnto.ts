// Land's rebase of the change onto the default branch in its own tree (mergeStation.ts): a conflict only in files a
// generator writes takes the default branch's side for its generators to write anew; any other conflict is aborted.
import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../lineMerge.js";
import { generatorsFor, type Generator } from "./generatedFiles";
import { carryCommits } from "./landBatch";

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const tail = (text: string) => lines(text).slice(-5).join(" | ");

/** Rebase the tree's HEAD onto `onto`. A stop whose conflicts are all files `generators` write takes `onto`'s side of
 *  them and goes on (`taken` names them, for their generators to write anew); any other conflict is aborted, leaving
 *  the tree as it was. */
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
