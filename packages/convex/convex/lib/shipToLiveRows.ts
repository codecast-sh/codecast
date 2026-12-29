// What the Ship-to-Live page (scripts/ship-to-live) may read of a run, a lease grant, a CI lease and a deploy: ids,
// times, states and counts. No title, prompt, output, error text, branch, holder, person or machine leaves the server.
// Where measure.py needs a fact that sits in such a text (why a run stopped, the sha Merge landed, the deploys a run
// waited on), it is read here and leaves as a code, a sha or a dp-N. Pure, so the same rows give the same facts anywhere.
import type { Doc } from "../_generated/dataModel";

/** The two repositories the page measures, as grants, CI leases and deploys name them. */
const MEASURED = ["codecast-sh/codecast", "union-ai/union-mobile"];
const measured = (repository: string) => MEASURED.includes(repository.toLowerCase());

/** The repository a run shipped, from its checkout's path (runs from before `repository` was recorded have only that). */
export function runRepo(path: string | undefined): "codecast" | "union" | null {
  const p = path ?? "";
  if (p.includes("union-mobile")) return "union";
  if (p.includes("/codecast") && !p.includes("union")) return "codecast";
  return null;
}

/** Why a run stopped, as one of a fixed set of codes (measure.py STOP_CAUSES words them). The first match wins. */
const STOP_CAUSES: ReadonlyArray<readonly [RegExp, string]> = [
  [/Cancelled by user/, "cancelled"],
  [/No runner started it/, "no_runner"],
  [/could not run the project's check|No machine could run the project's check/, "check_could_not_run"],
  [/sent the change back \d+ times/, "fix_round_cap"],
  [/max_visits=\d+ exceeded on land__retest/, "retest_cap"],
  [/max_visits=\d+ exceeded on land__rebase/, "rebase_cap"],
  [/origin\/main moved after CI tested/, "main_moved"],
  [/CI could not be read|CI runner gave no verdict|CI unread/, "ci_unreadable"],
  [/could not be pushed|could not be opened/, "push_failed"],
  // A no-session stop quotes Land's words, which can include a lease wait: it is the no-session end.
  [/came from no session/, "no_session"],
  [/waiting for the lease/, "lease_line"],
  [/no outgoing edge from land__unshipped/, "no_route"],
  [/killed after \d+m/, "hand_killed"],
  [/reset or rebased the run's worktree/, "worktree_moved"],
  [/cannot resume on this machine|has commits origin does not|Could not make the worktree/, "could_not_start"],
  [/^Stopped/, "stopped"],
];
export const stopCause = (reason: string | undefined): string | null =>
  (reason && STOP_CAUSES.find(([rx]) => rx.test(reason))?.[1]) || null;

/** The stations that say a Union run reached main, and the one whose output names the sha. */
const LANDED = ["land__landed", "drive__merged"];

type Run = Pick<Doc<"workflow_runs">,
  "_id" | "task_id" | "workflow_name" | "project_path" | "status" | "current_node_id" | "node_statuses" | "fail_reason" | "merge"
  | "landing" | "pr" | "station_rebases" | "visits_reset_at" | "created_at">;

/**
 * A run of the change flow on a measured repository, or a run of any other flow that landed on Union's main (a deploy's
 * age is read from every landing), as the page measures it; null for every other run.
 */
export function runRow(r: Run) {
  const repo = runRepo(r.project_path);
  if (!repo) return null;
  const change = r.workflow_name === "change";
  const landed = repo === "union" && (!!r.merge || r.node_statuses.some((n) => LANDED.includes(n.node_id)));
  if (!change && !landed) return null;
  const preview = (id: string) => r.node_statuses.find((n) => n.node_id === id)?.result_preview;
  return {
    _id: r._id,
    repo,
    change,
    task_id: r.task_id,
    status: r.status,
    current_node_id: r.current_node_id,
    stop_cause: stopCause(r.fail_reason),
    created_at: r.created_at,
    visits_reset_at: r.visits_reset_at,
    node_statuses: r.node_statuses
      .filter((n) => change || LANDED.includes(n.node_id))
      .map((n) => ({ node_id: n.node_id, status: n.status, started_at: n.started_at, completed_at: n.completed_at, visits: n.visits })),
    merge: r.merge && { sha: r.merge.sha, at: r.merge.at, outside: !!r.merge.outside },
    // The sha Merge put on main: the JSON in its output ("Landed on main as ..."), else the merge record.
    landed_sha: preview("land__merge")?.match(/"sha":"([0-9a-f]{40})"/)?.[1] ?? r.merge?.sha,
    // The deploys the Deploy segment waited on ("Live: <sha> on cli dp-1, web dp-2").
    waited_deploys: [...(preview("direct_deploy__wait") || preview("deploy__wait") || "").matchAll(/\w+ (dp-\d+)/g)].map((m) => m[1]),
    landing: r.landing && { sha: r.landing.sha, first_sha: r.landing.first_sha },
    pr: r.pr && { head_sha: r.pr.head_sha, first_head_sha: r.pr.first_head_sha },
    station_rebases: r.station_rebases?.map((s) => ({ from: s.from, to: s.to })),
  };
}

export function grantRow(g: Doc<"repo_lease_grants">) {
  if (!measured(g.repository)) return null;
  return { _id: g._id, run_id: g.run_id, asked_at: g.asked_at, granted_at: g.granted_at, ended_at: g.ended_at, end: g.end };
}

/** A CI lease's conclusion is a free string (a superseded one names the commit above it): one of the known words, or "other". */
const CONCLUSIONS = ["success", "failure", "infra", "not_triggered", "refused", "superseded"];

export function ciLeaseRow(c: Doc<"ci_leases">) {
  if (!measured(c.repository)) return null;
  return {
    _id: c._id, repository: c.repository, sha: c.sha, event: c.event, status: c.status,
    conclusion: c.conclusion && (CONCLUSIONS.find((w) => c.conclusion!.startsWith(w)) ?? "other"),
    attempts: c.attempts, queued_at: c.queued_at, claimed_at: c.claimed_at, updated_at: c.updated_at,
  };
}

export function deployRow(d: Doc<"deploys">) {
  if (!d.repository || !measured(d.repository)) return null;
  return {
    _id: d._id, short_id: d.short_id, repository: d.repository, target: d.target, status: d.status, sha: d.sha,
    // Only a Union production deploy is matched to the landings it carried.
    commits: d.repository.toLowerCase() === MEASURED[1] && d.target === "production" ? d.commits?.map((c) => ({ sha: c.sha })) : undefined,
    created_at: d.created_at, sent_at: d.sent_at, live_at: d.live_at, updated_at: d.updated_at,
  };
}
