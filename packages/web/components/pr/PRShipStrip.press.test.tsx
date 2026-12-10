import { describe, expect, mock, test } from "bun:test";

// ct-108045: when a pull request's Ship run waits on the person, or has stopped, the strip's press is the thing to do
// (answer the decision, ask again, open the run), not the generic way out to the Deploys page. Today the decision is an
// underlined state word inside the stepper while "Open on Deploys" is the only button, and a stopped run links nowhere.

mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));
let runs: any[] = [];
const realShipping = { ...(await import("../../hooks/useSyncShipping")) };
mock.module("../../hooks/useSyncShipping", () => ({ ...realShipping, useShipping: () => ({ shipping: { runs, shippers: [] }, error: false, live: true }) }));
const realShip = { ...(await import("../ShipControl")) };
mock.module("../ShipControl", () => ({ ...realShip, ShipControl: () => <button data-ship-control>Ship</button> }));
const realPill = { ...(await import("../EntityIdPill")) };
mock.module("../EntityIdPill", () => ({ ...realPill, EntityIdPill: ({ shortId, id }: any) => <span data-pill>{shortId ?? id}</span> }));

const { renderToStaticMarkup } = await import("react-dom/server");
const { PRShipStrip } = await import("./PRShipStrip");

const model: any = {
  teamId: "T1", repository: "acme/app", number: 101, open: true, merged: false, declares: true, rows: [], dormant: [], now: 0, mergedAt: null,
  shipsTo: [{ target: { _id: "t1", name: "cli", runs: "here", policy: "release" }, idle: false }], press: { open() {}, review: null }, headline: null,
};
const run = (over: any = {}) => ({
  _id: "r1", status: "paused", task_id: "t", task_short_id: "ct-9", task_title: "Fix", workflow_slug: "change", workflow_label: null,
  current_node_id: "merge", current_node_label: "Merge", node_statuses: [], pr: { repository: "acme/app", number: 101 }, fail_reason: null,
  ci_verdict: { green: true, head_sha: "a", at: 1 }, review_verdict: { verdict: "ship", at: 1 }, merge: null,
  gate_prompt: "Merge?", gate_node_id: "merge", gate_decision_short_id: "dc-7", gate_decision_status: "pending",
  spawner_conversation_id: null, stand_in: false, primary_conversation_id: null, project_path: null, user_id: "u", created_at: 1, updated_at: 2, ...over,
});
const strip = () => {
  const html = renderToStaticMarkup(<PRShipStrip pr={{ _id: "p1", number: 101 }} model={model} shepherd={null} authed />);
  const start = html.indexOf('class="pr-ship-act"');
  const act = start < 0 ? "" : html.slice(start, html.indexOf('class="pr-ship-meta"', start));
  // The presses in the strip's action slot, in order, apart from the way out to the Deploys page.
  const presses = [...act.matchAll(/<(a|button)\b[^>]*>/g)].map((m) => m[0]).filter((tag) => !tag.includes("data-pr-ship-deploys"));
  const hrefs = (tags: string[]) => tags.map((t) => /href="([^"]*)"/.exec(t)?.[1] ?? null);
  return { allHrefs: hrefs([...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0])), presses, pressHrefs: hrefs(presses) };
};

describe("the PR strip's press when its run waits on the person or has stopped (ct-108045)", () => {
  test("a run waiting on a decision: the strip's press opens that decision", () => {
    runs = [run()];
    expect(strip().pressHrefs).toContain("/decisions/dc-7");
  });

  test("a run stopped because its decision was dismissed: the strip still opens that decision, where it can be asked again", () => {
    runs = [run({ status: "failed", gate_decision_status: "dismissed", fail_reason: "Decision dismissed" })];
    const { allHrefs, pressHrefs } = strip();
    expect(allHrefs).toContain("/decisions/dc-7");
    expect(pressHrefs).toContain("/decisions/dc-7");
  });

  test("any other stopped run: the strip has a press besides Open on Deploys", () => {
    runs = [run({ status: "failed", gate_decision_short_id: null, gate_decision_status: null, fail_reason: "CI failed" })];
    expect(strip().presses.length).toBeGreaterThan(0);
  });
});
