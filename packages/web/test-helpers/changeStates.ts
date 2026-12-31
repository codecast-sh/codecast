// Every state a change's page can be in, as `codeChanges.get` answers it, and the pieces those answers are made of: the
// page's mount test holds the page to each (components/changes/__tests__/changeObjectPage.mount.test.tsx), and the
// screens gallery draws each (preview/changes). Nothing here runs a test, so a browser bundle can read it.
import type { CodeChangeDetail } from "@codecast/shared/contracts/codeChange";
import { CHANGE_NOW, checkingRun } from "./codeChanges";
import { fixtureId, TEAM_ID, VIEWER_ID } from "./ids";

type Detail = Partial<CodeChangeDetail>;

export const WS = `team:${TEAM_ID}`;
export const SHA = "ddddddd4444eeee5555ffff6666aaaa7777bbbb0";
export const BASE = "bbbbbbb1111cccc2222dddd3333eeee4444ffff0";
export const SES = fixtureId("sesone");
export const DEC = fixtureId("decone");
export const writer = (over: Record<string, unknown> = {}) => ({ conversation_id: SES, short_id: "jx7abcd", title: "Fix the stop", state: "idle" as const, paths: ["src/stop.ts"], path_count: 1, created_at: CHANGE_NOW, ...over });
export const session = { conversation_id: SES, short_id: "jx7abcd", title: "Fix the stop" };
export const at = (node: string, over: Record<string, unknown> = {}) => checkingRun("r1", { user_id: VIEWER_ID, current_node_id: node, node_statuses: [{ node_id: "ci", status: "completed", started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW - 8e5 }, { node_id: node, status: "running", started_at: CHANGE_NOW - 6e5 }], ...over } as any);
export const ended = (reason: string, over: Record<string, unknown> = {}) => at("ci", { status: "failed", fail_reason: reason, node_statuses: [{ node_id: "ci", status: "failed", started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW - 8e5 }], ...over });
export const pull = (over: Record<string, unknown> = {}) => ({ _id: fixtureId("prone"), repository: "acme/app", number: 12, title: "Say why", state: "open" as const, head_ref: "say-why", base_ref: "main", head_sha: SHA, created_at: CHANGE_NOW, updated_at: CHANGE_NOW, ...over });
export const landed = { landed_at: CHANGE_NOW, landed_sha: SHA, landed_base_sha: BASE, landed_shas: [SHA], commits: [{ sha: SHA, subject: "Say why it stopped", at: CHANGE_NOW }], reach_read: "read" as const };
export const deploy = (n: number, status: string, sha = SHA) => ({ short_id: `dp-${n}`, status, sha, at: CHANGE_NOW, url: null }) as any;
export const reach = (state: string, over: Record<string, unknown> = {}) => ({ state, sha: SHA, targets: [{ target: "web", state, deploy: state === "waiting" ? null : deploy(1, state === "live" ? "live" : "running"), now: null, ...over }] }) as any;
export const file = (filename: string, over: Record<string, unknown> = {}) => ({ filename, status: "modified", additions: 2, deletions: 1, changes: 3, patch: "@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d", ...over });

export const card = (over: Record<string, unknown> = {}) => ({ _id: DEC, short_id: "sd-9", conversation_id: SES, session_id: "s1", question: "Ship the new stop reasons?", options: [{ label: "Ship" }, { label: "No" }], blocking: true, status: "pending", created_at: CHANGE_NOW, asked_user_ids: [VIEWER_ID], ...over });
export const gate = { status: "paused", gate_node_id: "gate", gate_decision_id: DEC, gate_decision_status: "pending" };

export const asked = { waiting_on_session: { node_id: "ci", conversation_id: SES, since: CHANGE_NOW - 6e5, blocked: true } };
export const theAsk = (over: Record<string, unknown> = {}) => card({ question: "Keep the old words?", options: [{ label: "Keep" }, { label: "Replace" }], created_at: CHANGE_NOW, ...over });

export const target = (over: Record<string, any> = {}) => ({ name: "web", repository: "acme/app", runs: "here", policy: "manual", command: "deploy", rollback: null, paths: [], can_deploy: true, can_redeploy_sha: true, can_rollback: false, device_id: null, publisher_user_id: VIEWER_ID, live: null, open: null, history: [], ...over, queue: { known: true, truncated: false, commits: 1, untouched: 0, head_sha: SHA, head_ci: "passed", head_ci_url: null, shown: 1, groups: [], ...over.queue } });
export const heldRun = at("deploy", { node_statuses: [{ node_id: "land", status: "completed", started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW - 8e5 }, { node_id: "deploy", status: "running", started_at: CHANGE_NOW - 6e5, result_preview: "web: waiting for a press" }], merge: { sha: SHA, at: CHANGE_NOW - 8e5 } });
export type State = { over: Detail; now: string; open: string | null; act?: string | null; says?: string[]; never?: string[] };
export const STATES: Record<string, State> = {
  "no run yet, and a session is on it": { over: { writers: [writer()], writer: session }, now: "between turns (muted)", open: "work", says: ["Fix the stop"], never: ["Nobody recorded this"] },
  "named, and nobody has started": { over: { started_at: undefined, repository: undefined }, now: "not started (muted)", open: "", never: ["Code"] },
  "at its checks": { over: { runs: [checkingRun("r1")] }, now: "checking (yellow)", open: "check" },
  "at its review": { over: { runs: [at("review")] }, now: "reviewing (yellow)", open: "check" },
  "landing": { over: { runs: [at("land")] }, now: "landing (yellow)", open: "land" },
  "sent back by its run": { over: { runs: [at("fix", { waiting_on_session: { node_id: "ci", conversation_id: SES, since: CHANGE_NOW } })], writer: session }, now: "fixing (orange)", open: "check", act: "session" },
  "sent back by a reviewer on its pull request": { over: { pr_number: 12, pr: pull({ review_decision: "CHANGES_REQUESTED", checks_state: "success", checks: [{ name: "ci", status: "completed", conclusion: "success" }] }) }, now: "changes asked (orange)", open: "check", act: "pull", says: ["Open #12"] },
  "stopped at its checks": { over: { runs: [ended("Stopped: CI failed on this change")], writer: session }, now: "stopped (red)", open: "check", act: "attempt", says: ["Open the attempt"] },
  "stopped by a person": { over: { runs: [ended("Cancelled by user")] }, now: "stopped by someone (muted)", open: "check", act: "attempt" },
  "given up by whoever drove its run": { over: { runs: [ended("Stopped: Not merged: dropped", { current_node_id: "dropped" })] }, now: "given up (muted)", open: "check", act: "attempt" },
  "landing unknown": { over: { runs: [at("land", { status: "failed", fail_reason: "Stopped: It is not known whether this run landed the change" })] }, now: "landing unknown (dim)", open: "land", act: "attempt" },
  "ready to land, with only a pull request": { over: { pr_number: 12, pr: pull({ review_decision: "APPROVED", checks: [{ name: "ci", status: "completed", conclusion: "success" }] }) }, now: "ready to land (blue)", open: "land" },
  "landed, and its deploy is going out": { over: { ...landed, reach: reach("going_out") }, now: "deploying (yellow)", open: "deploy", says: ["web", "dp-1"] },
  "its deploy failed": { over: { ...landed, reach: reach("failed") }, now: "deploy failed (red)", open: "deploy", act: "deploy" },
  "landed, and nothing deploys it": { over: { ...landed, deploys: false }, now: "landed (green)", open: "land", says: ["ddddddd"] },
  "live": { over: { ...landed, reach: reach("live") }, now: "live (green)", open: "", act: null },
  "reverted": { over: { ...landed, reach: reach("live"), reverted_at: CHANGE_NOW, reverted_sha: BASE, later: [{ kind: "reverted", sha: BASE, at: CHANGE_NOW, change: { short_id: "chg-7", title: "Put it back" } }] }, now: "reverted (orange)", open: "live", act: null, says: ["by chg-7 Put it back"] },
  "dropped": { over: { closed_at: CHANGE_NOW }, now: "dropped (dim)", open: "work", act: null },
  "a landing whose deploys could not be read": { over: { ...landed, reach_read: "unreadable" }, now: "on main (muted)", open: "deploy" },
  "a run the reader may not see is on it": { over: { runs: [{ private: true, live: true }] }, now: "unknown (dim)", open: "check", says: ["A private attempt, still going"], act: null },
  "a private pull request": { over: { pr_number: 12, pr: { private: true } }, now: "unknown (dim)", open: "check", says: ["a private pull request"], act: null },
};
