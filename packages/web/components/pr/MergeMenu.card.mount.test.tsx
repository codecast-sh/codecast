// Merge on a pull request whose change waits at a Ship card (docs/architecture/changes.md CH10, rule 9): the server
// refuses it until a person answers, so the review and a refusal each lead to that card in one press.
// Run: cd packages/web && bun test --isolate components/pr/MergeMenu.card.mount.test.tsx
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../test-helpers/missingBackend";
import { changeAnswer, changeRow, checkingRun } from "../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/pr/acme/app/12");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const merges: any[] = [];
let answer: unknown = {};
const convex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convex, useAction: () => async (args: any) => { if ("method" in args) merges.push(args); return answer; } }));
const refusals: Array<{ words: string; action?: { label: string; onClick: () => void } }> = [];
mock.module("sonner", () => ({ toast: Object.assign(() => {}, { success: () => {}, error: (words: string, o?: any) => { refusals.push({ words, action: o?.action }); } }) }));

const { act } = await import("react");
const { MemoryRouter, useLocation } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { MergeMenu } = await import("./PRActions");

const WS = `team:${TEAM_ID}`;
const DEC = "dec1".padEnd(32, "0");
const pr = { _id: "pr1".padEnd(32, "0"), state: "open", repository: "acme/app", number: 12, title: "Say why", base_ref: "main", head_ref: "say-why", head_sha: "abc1234", checks_state: "success", mergeable: true, mergeable_state: "clean" };
const card = (over: Record<string, unknown> = {}) => ({ _id: DEC, short_id: "sd-9", question: "Ship the new stop reasons?", status: "pending", options: [{ label: "Ship" }, { label: "No" }], asked_user_ids: [], created_at: 1, ...over });
const held = checkingRun("run1".padEnd(32, "0"), { status: "paused", gate_node_id: "gate", gate_decision_id: DEC, gate_decision_status: "pending" });
const hold = (over: Record<string, unknown>) => {
  useInboxStore.setState({ codeChanges: { [changeRow(1)._id]: changeRow(1, { workspace: WS, pr_number: 12 }) } } as any);
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, pr_number: 12, ...over } as any);
};

let at = "";
const Where = () => { at = useLocation().pathname; return null; };
let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
const show = async () => { mounted = await mountSurface(<MemoryRouter initialEntries={["/pr/acme/app/12"]}><Where /><MergeMenu pr={pr} /></MemoryRouter>); };
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const click = (sel: string) => act(async () => { q(sel)!.click(); await new Promise((r) => setTimeout(r, 20)); });

beforeEach(() => {
  merges.length = refusals.length = 0;
  answer = {};
  for (const k of Object.keys(answers)) delete answers[k];
  useInboxStore.setState({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {} } as any);
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

test("a merge its Ship card holds cannot be confirmed, and its review opens the card", async () => {
  hold({ runs: [held], decision: card() });
  await show();
  await click("[data-pr-merge]");
  expect(q('[data-switch-row="Waits on"]')!.textContent).toContain("Ship the new stop reasons?");
  expect(q("[data-switch-confirm]")!.hasAttribute("disabled")).toBe(true);
  expect(q("[data-switch-confirm]")!.textContent).toContain("Waits on its card");
  await click("[data-switch-row-act]");
  expect(at).toBe("/decisions/sd-9");
  expect(q("[data-switch-review]")).toBeNull();
  expect(merges).toEqual([]);
});

test("a refusal leads to the card the run is held at, where the reader's rows do not say what it asks", async () => {
  hold({ runs: [held], decision: null });
  answer = { merged: false, error: "not merged: answer its card first" };
  await show();
  await click("[data-pr-merge]");
  await click("[data-switch-confirm]");
  expect(merges).toHaveLength(1);
  expect(refusals.map((r) => [r.words, r.action?.label])).toEqual([["not merged: answer its card first", "Open the card"]]);
  await act(async () => refusals[0]!.action!.onClick());
  expect(at).toBe(`/decisions/${DEC}`);
});

test("a merge pressed in a tab an agent drives says so, and a person's does not", async () => {
  for (const driven of [true, false]) {
    if (driven) sessionStorage.setItem("codecast-agent-tab", "1"); else sessionStorage.removeItem("codecast-agent-tab");
    await show();
    await click("[data-pr-merge]");
    await click("[data-switch-confirm]");
    await mounted!.unmount();
    mounted = null;
  }
  expect(merges.map((m) => m.agent_tab)).toEqual([true, undefined]);
});

test("a refusal of a change no card holds, or whose card is not the reader's to open, says only why", async () => {
  answer = { merged: false, error: "Head branch was modified" };
  for (const over of [{ runs: [checkingRun("run1".padEnd(32, "0"))] }, { runs: [held], decision: { private: true } }]) {
    hold(over);
    await show();
    await click("[data-pr-merge]");
    expect(q('[data-switch-row="Waits on"]')).toBeNull();
    await click("[data-switch-confirm]");
    await mounted!.unmount();
    mounted = null;
  }
  expect(refusals).toEqual([{ words: "Head branch was modified", action: undefined }, { words: "Head branch was modified", action: undefined }]);
});
