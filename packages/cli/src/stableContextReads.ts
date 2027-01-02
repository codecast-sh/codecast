// What the stable context reads from the server and the checkout, one function
// per read, each answering null (or "") when it fails, but for fetchOrgWhere, which throws. stableContext.ts puts
// them together, caches them and renders the text.

import path from "path";
import type { OrgWhere } from "@codecast/shared/contracts/orgWhere";
import { defaultConfigDir } from "./config/configDir.js";
import { formatModGuide } from "./mods/guide.js";
import type { PushedPoolRow } from "./workflow/flowPool.js";

/**
 * Where the session sits in the org (shared/contracts/orgWhere), or null when the server has nothing to say of it.
 * Throws when there is no answer, so a caller never takes an outage for an empty one. `cwd` is the session's
 * folder: before its row has synced, the folder's rules say which org it is in, never the person's active team.
 */
export async function fetchOrgWhere(siteUrl: string, apiToken: string, session?: string, cwd?: string, timeoutMs = 15_000): Promise<OrgWhere | null> {
  const response = await fetch(`${siteUrl}/cli/org/where`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, session, ...(cwd ? { cwd } : {}) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`org/where answered HTTP ${response.status}`);
  const where = (await response.json()) as OrgWhere | null;
  if (where && !Array.isArray(where.roles)) throw new Error("org/where answered in a shape this cast does not know");
  return where;
}

/**
 * One line naming the flows a change made here can run through (docs/architecture/flows.md FL7), read from this
 * checkout's pool with no network. Kept to one line: it rides the same 9,000-byte budget the feed gives way to.
 */
export async function flowsLine(cwd?: string, pushed: ReadonlyArray<PushedPoolRow> = [], defaultFlow?: string | null, undecided = false, retired: ReadonlyArray<string> = []): Promise<string> {
  try {
    // The pool's parser and templates load only here, so the CLI and the daemon don't carry them on every start.
    const [{ poolFlows, unretired, workspaceDefaultFlow }, { safeStartFactsAsync }, { CHANGE_FLOW_SLUG, flowPathWords, workspacePool }] = await Promise.all([import("./workflow/flowPool.js"), import("./workflow/startFacts.js"), import("@codecast/shared/contracts/flowPool")]);
    const dir = cwd ?? process.cwd();
    // The team's pool: the personal Ship is never named here (the run decides it, directoryTeam.ts).
    const pool = workspacePool(unretired(poolFlows(dir, null, pushed, undefined, await safeStartFactsAsync(dir)), retired), false).filter((f) => f.takes.includes("branch") && !f.errors.length);
    // The flow a nameless `cast flow run` runs, by the same rule.
    const lead = workspaceDefaultFlow(pool, defaultFlow);
    if (!lead) return "";
    const segments = pool.filter((f) => f !== lead && f.kind === "segment").map((f) => f.slug);
    const lines = pool.filter((f) => f !== lead && f.kind === "line").map((f) => f.slug);
    const parts = [
      // A checkout no team rule reads as the team's: the run decides how its change ships, so the line does not say.
      undecided && lead.slug === CHANGE_FLOW_SLUG && lead.where === "shipped"
        ? "the default is change (Ship: `cast flow run change` decides when it runs how this checkout's change ships)"
        : `the default is ${lead.slug} (${flowPathWords(lead).path})`,
      ...(segments.length ? [`the segments ${segments.join(", ")} each run one part of a change`] : []),
      ...(lines.length ? [`${lines.join(", ")} ${lines.length === 1 ? "is another whole line" : "are other whole lines"}`] : []),
    ];
    return `\n\n<flows>A finished change goes through a flow from the pool before it ships: ${parts.join("; ")}. \`cast flow run\` sends this session's own edits through the default (\`--task ct-N\` a task's branch), \`cast flow run <flow>\` through another, and \`cast flow show <flow>\` says what each step does. When this session owns its change, the flow it ships through is part of the work: if a step missed what it should have caught, made you wait or redo work for nothing, or a check that does not exist would have caught a problem you hit, say what you would change, and make the change with \`cast flow edit\` when it is small and clearly right (it ships through the flow like any change). When nothing got in the way, say nothing about the flow; a session whose brief gives it a fixed job, such as a station or a review, keeps to that job.</flows>`;
  } catch {
    return "";
  }
}

/** Report this checkout's own flows (workflow/repoFlowsReport.ts) when they changed since this machine last did. */
export async function sendRepoFlows(siteUrl: string, apiToken: string, cwd?: string): Promise<null> {
  // The parser loads only here, as for flowsLine.
  const { reportRepoFlows, reportDefaultBranchFlows } = await import("./workflow/repoFlowsReport.js");
  const post = (route: string) => async (report: object) => {
    const response = await fetch(`${siteUrl}/cli/repo-flows/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: apiToken, ...report }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = (await response.json().catch(() => null)) as { ok?: boolean } | null;
    return response.ok && !!result?.ok;
  };
  const marks = path.join(defaultConfigDir(), "repo-flows");
  await reportRepoFlows(cwd ?? process.cwd(), post("report"), marks);
  // The default branch's too, which the Flows page shows however far behind this checkout is.
  await reportDefaultBranchFlows(cwd ?? process.cwd(), post("default-branch"), marks);
  return null;
}

/** The team pool's published flows for a directory: its mapped team's, else none (session start reads no other
 *  team's). `flowsOn` says whether that workspace has the Flows feature on; undefined when the read failed or the
 *  server predates the flag, which leaves the line as it was. `defaultFlow` is the default flow that team set.
 *  `undecided` says the directory may ship through the personal Ship, which only the run itself decides (directoryTeam.ts). */
export async function fetchDirectoryPool(siteUrl: string, apiToken: string, cwd?: string): Promise<{ rows: PushedPoolRow[]; flowsOn?: boolean; defaultFlow?: string | null; retired: string[]; undecided: boolean } | null> {
  // Loaded here, off the boot graph.
  const where = await (await import("./directoryTeam.js")).sessionStartWorkspace(siteUrl, apiToken, cwd ?? process.cwd());
  const team = where?.ownsDefault && where.ws.kind === "team" ? where.ws.teamId : null;
  const response = await fetch(`${siteUrl}/cli/workflows/pool`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, ...(team ? { team_id: team } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json()) as { flows?: PushedPoolRow[]; flows_on?: boolean; default_flow?: string | null; retired_flows?: string[] };
  if (!response.ok) return null;
  return { rows: team ? data.flows ?? [] : [], flowsOn: typeof data.flows_on === "boolean" ? data.flows_on : undefined, defaultFlow: team ? data.default_flow ?? null : null, retired: team ? data.retired_flows ?? [] : [], undecided: !!where?.personal };
}

/**
 * What the mods running for this person ask of agents in this project (their
 * objects, their blocks, their own instructions), as a block to follow the
 * org context, "" when none apply, or null when the read fails. A team's mod applies
 * only in that team's projects.
 */
export async function fetchModsGuide(siteUrl: string, apiToken: string, cwd?: string): Promise<string | null> {
  const response = await fetch(`${siteUrl}/cli/mods/guide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, ...(cwd ? { project_path: cwd } : {}) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return null;
  const res = (await response.json()) as any;
  const text = res?.mods ? formatModGuide(res.mods) : "";
  return text ? `\n\n<mods>\nMods running for you add these to codecast. Use them where they fit.\n\n${text}\n</mods>` : "";
}
