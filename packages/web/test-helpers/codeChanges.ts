// A code change as the server sends it (contracts/codeChange), for the tests that feed one.
import type { CodeChangeDetail, CodeChangeRow, CodeChangeRun } from "@codecast/shared/contracts/codeChange";

export const CHANGE_NOW = 1_790_000_000_000;
const MIN = 60_000;

export const changeRow = (n: number, over: Partial<CodeChangeRow> = {}): CodeChangeRow => ({
  _id: `chg${String(n).padStart(6, "0")}`.padEnd(32, "0"), short_id: `chg-${n}`, user_id: "u_me", workspace: "team:t1", title: `Change ${n}`, title_source: "files", source: "branch",
  repository: "acme/app", started_at: CHANGE_NOW - 60 * MIN, created_at: CHANGE_NOW - 60 * MIN + n, updated_at: CHANGE_NOW - 30 * MIN, ...over,
});

export const changeAnswer = (n: number, over: Partial<CodeChangeDetail> = {}): CodeChangeDetail => ({
  ...changeRow(n), task: null, owner: "Dana", writer: null, asked_by: null, writers: [], pr: null, runs: [], notes: [], findings: [], decision: null,
  reach: null, reach_read: "none", deploys: true, commits: [], later: [], ...over,
});

/** A change run at its Check, live. */
export const checkingRun = (id: string, over: Partial<CodeChangeRun> = {}): CodeChangeRun => ({
  _id: id, workflow_name: "change", status: "running", user_id: "u_me", created_at: CHANGE_NOW - 10 * MIN, updated_at: CHANGE_NOW - MIN,
  current_node_id: "ci", node_statuses: [{ node_id: "ci", status: "running", started_at: CHANGE_NOW - 5 * MIN }], ...over,
});
