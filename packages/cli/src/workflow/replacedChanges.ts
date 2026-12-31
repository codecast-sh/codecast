// A checkout's pass can land work that is also in a writer's own open change (docs/architecture/changes.md CH9). The
// machine that landed it tells the server, which records that change as landed by the pass's commit: only the checkout knows which
// files that change froze, and whether each one reads on the default branch as the change left it.
import type { CodeChangeDetail } from "@codecast/shared/contracts/codeChange";
import type { Exec } from "../lineMerge.js";
import type { FrozenChange } from "./flowChangeFile.js";
import { frozenRuns } from "./runNames.js";

type Args = { top: string; sha: string; landed: FrozenChange | null; post: (route: string, body: any) => Promise<any>; exec: Exec; log: (line: string) => void };

/** The session changes frozen here whose every file the pass carried and `sha` holds as they left it. */
export function coveredChanges({ top, sha, landed, exec }: Pick<Args, "top" | "sha" | "landed" | "exec">): string[] {
  if (!landed?.change || landed.source !== "checkout") return [];
  const carried = new Set(landed.paths);
  const covered = new Set<string>();
  const seen = new Set<string>();
  // Newest first: an older freeze of the same change says nothing about how it left its files.
  for (const { change } of frozenRuns(top)) {
    if (!change.change || change.change === landed.change || change.source !== "session" || seen.has(change.change)) continue;
    seen.add(change.change);
    if (!change.paths.length || !change.paths.every((p) => carried.has(p))) continue;
    if (exec("git", ["diff", "--quiet", change.branch, sha, "--", ...change.paths.map((p) => `:(literal)${p}`)], top).status === 0) covered.add(change.change);
  }
  return [...covered];
}

/** Say that the open changes a landed pass covers landed with it. One the server did not hear of stays open, for its own run to find landed. */
export async function tellReplaced(args: Args): Promise<void> {
  for (const change of coveredChanges(args)) {
    try {
      const row: CodeChangeDetail | null = await args.post("/cli/code-changes/get", { change });
      if (!row || row.landed_at || row.closed_at) continue;
      await args.post("/cli/code-changes/replaced", { change, by: args.landed!.change });
      args.log(`${change} landed too: ${args.landed!.change} carried every file of it`);
    } catch (err) { args.log(`${change} could not be marked landed with ${args.landed!.change}: ${err instanceof Error ? err.message : String(err)}`); }
  }
}
