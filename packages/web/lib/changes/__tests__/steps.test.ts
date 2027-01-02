// The stations of a run that its change's page lists (lib/changes/steps.ts), which one leads, and where a stopped one goes on.
// Run: cd packages/web && bun test lib/changes/__tests__/steps.test.ts
import { expect, test } from "bun:test";
import { runPath, type ReportRun, type ReportStep } from "../../line/runReport";
import { resumeAtStop, resumeOf } from "../../ship/resumeAt";
import { focusStep, meantSteps } from "../steps";

const step = (id: string, state: ReportStep["state"] = "done"): ReportStep => ({ id, label: id, state, result: "" }) as ReportStep;
const ids = (steps: ReadonlyArray<ReportStep>) => steps.map((s) => s.id);

test("a flow's wiring and what it does for itself are left out, and a person's steps are kept in order", () => {
  expect(ids(meantSteps(["pr", "checks", "ci", "review", "joined", "verdicts", "brief", "merge", "landed", "deploy__wait"].map((id) => step(id))))).toEqual(["ci", "review", "brief", "merge", "deploy__wait"]);
});
test("a step the flow does for itself shows where it is what went wrong; its wiring never does", () => {
  expect(ids(meantSteps([step("pr", "failed"), step("joined", "failed"), step("review")]))).toEqual(["pr", "review"]);
});
test("a repo's own graph marks its steps by itself", () => {
  const graph = [{ id: "fan", type: "parallel_fanout" }, { id: "lint", type: "command" }, { id: "tidy", type: "command", fold: true }];
  expect(ids(meantSteps(["fan", "lint", "tidy"].map((id) => step(id)), graph))).toEqual(["lint"]);
});
test("the step that runs or waits leads, else the last that failed, else none", () => {
  expect(focusStep([step("ci", "failed"), step("review", "live")])?.id).toBe("review");
  expect(focusStep([step("ci", "failed"), step("merge", "failed"), step("x")])?.id).toBe("merge");
  expect(focusStep([step("ci")])).toBeNull();
});

const run = (over: Partial<ReportRun>): ReportRun => ({ _id: "r", workflow_name: "change", status: "running", created_at: 1, current_node_id: "brief", node_statuses: ["ci", "review"].map((node_id) => ({ node_id, status: "completed", started_at: 100, completed_at: 200 })), ...over }) as unknown as ReportRun;
const said = (over: Partial<ReportRun>) => Object.fromEntries(runPath(run(over)).flatMap((p) => p.steps).map((s) => [s.id, `${s.state}: ${s.result}`]));

test("the run's own review verdict speaks, and only for the visit it was given on", () => {
  expect(said({ review_verdict: { verdict: "changes", at: 150 } } as any).review).toBe("failed: Review asked for changes");
  expect(said({ review_verdict: { verdict: "approve", at: 150 } } as any).review).toBe("done: Review approved");
  // The last round's verdict says nothing of a review that started after it.
  expect(said({ review_verdict: { verdict: "changes", at: 50 } } as any).review).toBe("done: Reviewed");
});
test("codecast's own flow names its stations direct_ci and direct_review, and they say the same", () => {
  const steps = ["direct_review", "direct_ci"].map((node_id, i) => ({ node_id, status: "completed", started_at: 100 + i, completed_at: 200 + i }));
  const direct = (over: object) => said({ workflow_name: "change", current_node_id: "land__ship", node_statuses: steps, ...over } as any);
  expect(direct({ review_verdict: { verdict: "approve", at: 150 }, ci_verdict: { green: false, at: 150 } })).toMatchObject({ direct_review: "done: Review approved" });
  expect(direct({ ci_verdict: { green: false, at: 150 } }).direct_ci).toStartWith("failed:");
});
test("findings the run fixed leave no failure standing on the review", () => {
  const node_statuses = [["direct_review", 200], ["direct_revise", 300], ["direct_ci", 400]].map(([node_id, completed_at]) => ({ node_id, status: "completed", started_at: 100, completed_at }));
  expect(said({ current_node_id: "land__ship", node_statuses, review_verdict: { verdict: "changes", at: 150 } } as any).direct_review).toBe("noted: Review asked for changes");
});
test("a step whose session asked a person waits for the answer, and works again once it has one", () => {
  const asks = run({ current_node_id: "brief", node_statuses: [{ node_id: "brief", status: "running", started_at: 100 }], waiting_on_session: { node_id: "brief", since: 1, blocked: true } } as any);
  const brief = (askOpen?: boolean) => runPath(asks, null, null, { askOpen }).flatMap((p) => p.steps).map((s) => s.state);
  expect([brief(), brief(true), brief(false)]).toEqual([["waiting"], ["waiting"], ["live"]]);
});
test("a run a person stopped cut its station off: nothing failed there", () => {
  const cut = said({ status: "failed", fail_reason: "Cancelled by user (Dana)", current_node_id: "ci", node_statuses: [{ node_id: "ci", status: "failed", started_at: 100, completed_at: 200 }] } as any);
  expect(cut.ci).toBe("noted: Stopped before it finished");
});

test("a stop goes on from the station the server recorded, by its label, where its own words name none", () => {
  const stopped = { status: "failed", current_node_id: "ci", stop_station: "ci", node_statuses: [{ node_id: "ci", label: "CI" }] };
  expect(resumeAtStop(stopped)).toEqual({ at: "ci", label: "CI" });
  expect(resumeAtStop({ ...stopped, status: "running" })).toBeNull();
  // The run's own card keeps to the words alone.
  expect(resumeOf(stopped)).toBeNull();
});
