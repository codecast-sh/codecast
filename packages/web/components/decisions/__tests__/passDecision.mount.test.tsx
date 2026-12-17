import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// Pass takes a note and Escalate sits beside it (convex decisionHandoff.ts):
// picking a teammate opens a note step, and Escalate names whom it goes to and
// will not send without a note. The card then shows the note to its new owner.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
import { useInboxStore } from "../../../store/inboxStore";
import { PassDecision } from "../PassDecision";
import { HandoffNote } from "../DecisionParties";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { withTeamRoster } from "../../../test-helpers/teamRoster";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";
import { applyCollectionFeed } from "../../../hooks/useSyncCollection";
import { handoffPartyRows } from "../../../hooks/useHandoffParty";
import { ConvexProvider } from "convex/react";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const convex = offlineConvexClient();
const passed: any[] = [];
const escalated: any[] = [];
beforeEach(() => {
  passed.length = 0;
  escalated.length = 0;
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" },
    ...withTeamRoster([{ _id: "u1", name: "Me", role: "member" }, { _id: "u2", name: "Sam", role: "member" }, { _id: "u3", name: "Morgan", role: "admin" }, { _id: "b1", name: "Bot", role: "admin", is_bot: true }], { team: "t1", clientState: useInboxStore.getState().clientState }),
    orgTree: { workspace: { kind: "team", id: "t1", name: "Acme" }, people: [{ user_id: "u1", managers: [{ kind: "user", user_id: "u3" }] }], roles: [], anchors: [] },
    sessionDecisions: { d1: { _id: "d1", status: "pending", team_id: "t1", holder_key: "user:u1", holder: { kind: "user", id: "u1" } } },
    passDecision: (...args: any[]) => passed.push(args),
    escalateDecision: (...args: any[]) => escalated.push(args),
  } as any);
});

function Harness() {
  const [open, setOpen] = useState(false);
  return <ConvexProvider client={convex}><PassDecision decisionId="d1" open={open} onOpenChange={setOpen} keys={false} /></ConvexProvider>;
}

async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(ui));
  return { container, unmount: () => act(() => root.unmount()) };
}
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
async function type(el: HTMLTextAreaElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => { setter.call(el, text); el.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
}
const buttonNamed = (root: Element, words: string) => [...root.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(words));

test("Pass: picking a teammate opens a note step, and the note rides the pass", async () => {
  const { container, unmount } = await mount(<Harness />);
  await click(buttonNamed(container, "Pass to"));
  await click([...container.querySelectorAll("button")].find((b) => b.textContent?.endsWith("Sam")));
  const form = container.querySelector("[data-decision-handoff-form=note]")!;
  expect(form.textContent).toContain("Sam");
  await type(form.querySelector("textarea")!, "You know the parser");
  await click(buttonNamed(form, "Pass"));
  expect(passed).toEqual([["d1", { kind: "user", id: "u2" }, "You know the parser"]]);
  expect(container.querySelector("[data-decision-handoff-form]")).toBeNull();
  unmount();
});

test("Escalate: names the owner's manager and sends only with a note", async () => {
  const { container, unmount } = await mount(<Harness />);
  await click(container.querySelector("[data-decision-escalate]"));
  const form = container.querySelector("[data-decision-handoff-form=escalate]")!;
  expect(form.textContent).toContain("Escalate to");
  expect(form.textContent).toContain("Morgan");
  const send = buttonNamed(form, "Escalate") as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  await click(send);
  expect(escalated).toEqual([]);
  await type(form.querySelector("textarea")!, "Costs money");
  expect((buttonNamed(form, "Escalate") as HTMLButtonElement).disabled).toBe(false);
  await click(buttonNamed(form, "Escalate"));
  expect(escalated).toEqual([["d1", "Costs money"]]);
  unmount();
});

test("a card from another workspace offers that workspace's people and roles, not the open one's", async () => {
  useInboxStore.setState({
    sessionDecisions: { d1: { _id: "d1", status: "pending", team_id: "t2", holder_key: "user:u1", holder: { kind: "user", id: "u1" } } },
    viewerRoles: {
      r1: { _id: "r1", short_id: "rl-1", handle: "acme-ops", name: "Acme Ops", status: "active", team_id: "t1" },
      r2: { _id: "r2", short_id: "rl-2", handle: "union-eng", name: "Union Eng", status: "active", team_id: "t2" },
    },
    decisionHandoffParties: {},
  } as any);
  // What decisionHandoff.handoffParty answers, through the hook's own feed (one object, not rows).
  applyCollectionFeed("decisionHandoffParties", { _id: "d1", team_id: "t2", people: [{ _id: "u1", name: "Me" }, { _id: "u7", name: "Ashot" }], escalate_to: ["u7"], escalate_role: null }, handoffPartyRows);
  const { container, unmount } = await mount(<Harness />);
  await click(buttonNamed(container, "Pass to"));
  const names = [...container.querySelectorAll("button")].map((b) => b.textContent ?? "");
  expect(names.some((t) => t.endsWith("Ashot"))).toBe(true);
  expect(names.some((t) => t.includes("Union Eng"))).toBe(true);
  expect(names.some((t) => t.endsWith("Sam") || t.endsWith("Morgan") || t.includes("Acme Ops"))).toBe(false);
  await click([...container.querySelectorAll("button")].find((b) => b.textContent?.endsWith("Ashot")));
  await click(buttonNamed(container.querySelector("[data-decision-handoff-form=note]")!, "Pass"));
  expect(passed).toEqual([["d1", { kind: "user", id: "u7" }, ""]]);
  await click(container.querySelector("[data-decision-escalate]"));
  expect(container.querySelector("[data-decision-handoff-form=escalate]")!.textContent).toContain("Ashot");
  unmount();
});

test("this workspace's card whose owner reports to a role with a standing session names that role, as another workspace's would", async () => {
  const role = { _id: "r1", short_id: "rl-1", handle: "acme-ops", name: "Acme Ops", status: "active", reports_to: { kind: "user", user_id: "u3" }, scope: { project_ids: [] } };
  useInboxStore.setState({ orgTree: { workspace: { kind: "team", id: "t1", name: "Acme" }, people: [{ user_id: "u1", managers: [{ kind: "role", role_id: "r1" }] }], roles: [{ ...role, standing: { _id: "c-ops" } }], anchors: [] } } as any);
  const named = await mount(<Harness />);
  await click(named.container.querySelector("[data-decision-escalate]"));
  expect(named.container.querySelector("[data-decision-handoff-form=escalate]")!.textContent).toContain("Acme Ops @acme-ops");
  named.unmount();
  // No standing session: escalateCore falls through to the people above the role.
  useInboxStore.setState({ orgTree: { workspace: { kind: "team", id: "t1", name: "Acme" }, people: [{ user_id: "u1", managers: [{ kind: "role", role_id: "r1" }] }], roles: [role], anchors: [] } } as any);
  const unheard = await mount(<Harness />);
  await click(unheard.container.querySelector("[data-decision-escalate]"));
  expect(unheard.container.querySelector("[data-decision-handoff-form=escalate]")!.textContent).not.toContain("Acme Ops");
  unheard.unmount();
});

test("another workspace's card whose owner reports to a role escalates to that role", async () => {
  useInboxStore.setState({
    sessionDecisions: { d1: { _id: "d1", status: "pending", team_id: "t2", holder_key: "user:u1", holder: { kind: "user", id: "u1" } } },
    decisionHandoffParties: {},
  } as any);
  applyCollectionFeed("decisionHandoffParties", { _id: "d1", team_id: "t2", people: [{ _id: "u7", name: "Ashot" }], escalate_to: ["u7"], escalate_role: { _id: "r2", name: "Union Eng", handle: "union-eng" } }, handoffPartyRows);
  const { container, unmount } = await mount(<Harness />);
  await click(container.querySelector("[data-decision-escalate]"));
  const form = container.querySelector("[data-decision-handoff-form=escalate]")!;
  expect(form.textContent).toContain("Union Eng @union-eng");
  expect(form.textContent).not.toContain("Ashot");
  unmount();
});

test("a private session's card offers the workspaces its session can move to, then that team's people", async () => {
  const moved: any[] = [];
  useInboxStore.setState({
    // No team on the card: its session is private, so nobody can take it yet.
    sessionDecisions: { d1: { _id: "d1", status: "pending", conversation_id: "c1", holder_key: "user:u1", holder: { kind: "user", id: "u1" } } },
    sessions: { c1: { _id: "c1", user_id: "u1", is_private: true, team_visibility: "private" } },
    teams: [{ _id: "k97b3xkt3wvhmc3p03dgwxtfr583m6bg", name: "Union" }, { _id: "k97b3xkt3wvhmc3p03dgwxtfr583m6bh", name: "Acme" }],
    decisionHandoffParties: {},
    moveSessionToWorkspace: (...args: any[]) => moved.push(args),
  } as any);
  applyCollectionFeed("decisionHandoffParties", { _id: "d1", team_id: null, people: [], escalate_to: [], escalate_role: null }, handoffPartyRows);
  const { container, unmount } = await mount(<Harness />);
  await click(buttonNamed(container, "Pass to"));
  expect(container.textContent).not.toContain("No match");
  expect(container.querySelector("input")).toBeNull();
  const rows = [...container.querySelectorAll("button")].map((b) => b.textContent ?? "");
  expect(rows.filter((t) => t === "Acme" || t === "Union")).toEqual(["Acme", "Union"]);
  expect(rows).not.toContain("Personal");
  await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Union"));
  expect(moved).toEqual([["c1", "k97b3xkt3wvhmc3p03dgwxtfr583m6bg"]]);
  expect(passed).toEqual([]);
  // The server restamps the card with the team: the open picker lists that team's people.
  await act(async () => {
    useInboxStore.setState({ sessionDecisions: { d1: { _id: "d1", status: "pending", conversation_id: "c1", team_id: "t1", holder_key: "user:u1", holder: { kind: "user", id: "u1" } } } } as any);
  });
  const people = [...container.querySelectorAll("button")].map((b) => b.textContent ?? "");
  expect(people.some((t) => t.endsWith("Sam"))).toBe(true);
  expect(people).not.toContain("Union");
  unmount();
});

test("the card shows the note to its new owner, escalated or passed", async () => {
  const up = await mount(<HandoffNote decision={{ status: "pending", passed_to: { id: "u3", kind: "user", by: "u1", note: "Costs money" }, escalated: { at: 1, by: "u1", note: "Costs money", to: ["u3"] } } as any} />);
  expect(up.container.querySelector("[data-decision-handoff=escalated]")?.textContent).toContain("Costs money");
  up.unmount();
  // Codecast's own escalation (convex lib/cardWaiters.ts) has no sender: the card shows the count.
  const waited = await mount(<HandoffNote decision={{ status: "pending", escalated: { at: 1, note: "3 changes wait on this", to: ["u3"], waiting: 3 } } as any} />);
  expect(waited.container.querySelector("[data-decision-handoff=escalated]")?.textContent).toContain("3 changes wait on this");
  waited.unmount();
  const pass = await mount(<HandoffNote decision={{ status: "pending", passed_to: { id: "u2", kind: "user", by: "u1", note: "Yours" } } as any} />);
  expect(pass.container.querySelector("[data-decision-handoff=passed]")?.textContent).toContain("Yours");
  pass.unmount();
  const none = await mount(<HandoffNote decision={{ status: "answered", passed_to: { id: "u2", kind: "user", note: "Yours" } } as any} />);
  expect(none.container.innerHTML).toBe("");
  none.unmount();
});

test("a card held for someone off today says whom it covers for, until it is passed on", async () => {
  const cover = await mount(<HandoffNote decision={{ status: "pending", covering_for: "u2" } as any} />);
  expect(cover.container.querySelector("[data-decision-handoff=covering]")?.textContent).toContain("covering for");
  cover.unmount();
  const passed = await mount(<HandoffNote decision={{ status: "pending", covering_for: "u2", passed_to: { id: "u3", kind: "user", by: "u1" } } as any} />);
  expect(passed.container.innerHTML).toBe("");
  passed.unmount();
  const settled = await mount(<HandoffNote decision={{ status: "answered", covering_for: "u2" } as any} />);
  expect(settled.container.innerHTML).toBe("");
  settled.unmount();
});
