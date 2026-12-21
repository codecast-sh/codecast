// `cast flow retire` and `cast flow restore <flow>` (ct-112198): a team takes flows it does not use out of its library,
// a library flow of its own or a built-in template alike, and brings one back. Retiring only hides: the team's pool
// (cast flow ls, session start's <flows> line, the Flows page) stops listing the flow, and a run already on it keeps
// the versions it started on. A flow another live flow composes (runs as a segment, or extends) is refused, naming
// them, since only here are the built-in templates read. The server's side is convex workflows.setRetiredForCli.
import type { Command } from "commander";
import { notFoundLine } from "./argChecks.js";
import { poolWorkspace, readPool } from "./flowFind.js";
import type { FlowDeps } from "./flowCommand.js";
import type { Workspace } from "./resolveWorkspace.js";
import { composersOf } from "./workflow/flowPool.js";

type RetireReply = { error?: string; team?: string; changed: string[]; unchanged: string[]; retired_flows: string[] };

async function setRetired(deps: Pick<FlowDeps, "cliPost">, ws: Workspace, slugs: string[], retired: boolean): Promise<RetireReply> {
  if (ws.kind !== "team") throw new Error("A team retires its flows: name it with --team");
  const r = await deps.cliPost("/cli/flows/retire", { team_id: ws.teamId, slugs, retired }, { throwOnError: true });
  if (r?.error) throw new Error(r.error);
  return r;
}

/** Why these flows cannot retire from this pool, or null when they can: one not in it, a repository's own, or one a
 *  live flow composes (all-or-nothing, so a flow and what composes it retire together). */
export function retireRefusal(pool: Parameters<typeof composersOf>[0], retired: ReadonlyArray<string>, slugs: string[]): string | null {
  for (const s of slugs) {
    if (retired.includes(s)) continue;
    const f = pool.find((p) => p.slug === s);
    if (!f) return notFoundLine("flow", s, "cast flow ls");
    if (f.where === "repo") return `✗ ${s} is this repository's own flow (.codecast/flows/${s}.cast), not the library's: delete the file to retire it`;
  }
  const composers = composersOf(pool, slugs);
  if (!composers.length) return null;
  const said = composers.map((c) => `${c.slug} composes ${c.composes.join(", ")}`).join("; ");
  return `✗ Nothing retired: ${said}. Retire ${composers.length === 1 ? "it" : "them"} in the same command, or keep ${slugs.length === 1 ? "it" : "them"}.`;
}

/** `cast flow restore <flow>` with no version: the team's retired flow back in its library. */
export async function restoreRetired(deps: Pick<FlowDeps, "cliPost"> & { readWorkspace?: (team?: string) => Promise<Workspace>; directoryWorkspace?: () => Promise<{ ws: Workspace }> }, name: string, team?: string): Promise<void> {
  // The workspace `cast flow retire` reads: the team given, else the one this directory's flows are read from.
  const ws = !team && deps.directoryWorkspace ? (await deps.directoryWorkspace()).ws : await deps.readWorkspace!(team);
  const slug = name.replace(/\.cast$/, "");
  const r = await setRetired(deps, ws, [slug], false);
  if (!r.changed.length) throw new Error(`${slug} is not retired in ${r.team}: name a version to restore (cast flow versions ${slug})`);
  console.log(`${slug}  back in ${r.team}'s library`);
}

/** Retire these flows from the pool the directory reads (or --team's), or say why not. */
async function retire(deps: FlowDeps, names: string[], team?: string): Promise<RetireReply | { refused: string }> {
  const at = poolWorkspace(deps, team);
  const { ws } = await at;
  const { flows: pool, retired, failed } = await readPool(deps, at);
  if (failed) throw new Error(`The team's library could not be read: ${failed}`);
  const slugs = [...new Set(names.map((n) => n.replace(/\.cast$/, "")))];
  const refused = retireRefusal(pool, retired, slugs);
  return refused ? { refused } : await setRetired(deps, ws, slugs, true);
}

export function registerFlowRetireCommand(flow: Command, deps: FlowDeps): void {
  flow
    .command("retire <flows...>")
    .description("Take flows the team does not use out of its library, its own or built-in ones: cast flow ls and the Flows page stop listing them, runs already on one keep running; cast flow restore <flow> brings one back")
    .option("--team <name>", "The team whose library it is (default: the workspace this directory reads)")
    .action(async (names: string[], opts: { team?: string }) => {
      const said = await retire(deps, names, opts.team).catch((err: unknown) => ({ refused: `✗ ${err instanceof Error ? err.message : String(err)}` }));
      if ("refused" in said) { console.error(said.refused); process.exit(1); }
      if (said.changed.length) console.log(`Retired from ${said.team}'s library: ${said.changed.join(", ")}`);
      if (said.unchanged.length) console.log(`Already retired: ${said.unchanged.join(", ")}`);
      console.log(`\x1b[2mBring one back: cast flow restore <flow>\x1b[0m`);
    });
}
