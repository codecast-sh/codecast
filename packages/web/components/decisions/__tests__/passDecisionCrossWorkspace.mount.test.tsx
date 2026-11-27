import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// The decision queue is viewer-scoped: it shows decisions from every workspace
// the viewer belongs to. Pass and Escalate on one of them must offer the people
// of that decision's workspace, not only the window's active one, and must not
// need (or cause) a switch of the window's workspace (ct-102633).
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
// The open panel feeds the decision's team roster; that feeder needs a Convex
// client, so it is stubbed (the same stub as passDecision.mount.test.tsx) and
// the roster is seeded below as the feeder would leave it.
const realFeeder = { ...(await import("../../../hooks/useSyncTeamMembers")) };
mock.module("../../../hooks/useSyncTeamMembers", () => ({ ...realFeeder, useSyncTeamMembers: () => ({ error: undefined }) }));
import { useInboxStore } from "../../../store/inboxStore";
import { PassDecision } from "../PassDecision";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { stampRoster } from "../../../lib/activeTeam";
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

const passed: any[] = [];
const escalated: any[] = [];
beforeEach(() => {
  passed.length = 0;
  escalated.length = 0;
  const cs = useInboxStore.getState().clientState ?? {};
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" },
    // The window is on Acme (t1). The viewer is also in Union (t2), whose people
    // the store knows, stamped with their team.
    teams: [{ _id: "t1", name: "Acme" }, { _id: "t2", name: "Union" }],
    teamMembers: [
      ...stampRoster([{ _id: "u1", name: "Me", role: "member" }, { _id: "u2", name: "Sam", role: "member" }], "t1"),
      ...stampRoster([{ _id: "u1", name: "Me", role: "member" }, { _id: "u9", name: "Samvit", role: "member" }, { _id: "u8", name: "Riley", role: "admin" }], "t2"),
    ],
    clientState: { ...cs, ui: { ...(cs as any).ui, active_team_id: "t1" } },
    orgTree: { workspace: { kind: "team", id: "t1", name: "Acme" }, people: [], roles: [], anchors: [] },
    // A decision from Union, held by the viewer, shown in the viewer-wide queue.
    sessionDecisions: { d2: { _id: "d2", status: "pending", team_id: "t2", workspace: "team:t2", holder_key: "user:u1", holder: { kind: "user", id: "u1" } } },
    passDecision: (...args: any[]) => passed.push(args),
    escalateDecision: (...args: any[]) => escalated.push(args),
  } as any);
});

function Harness() {
  const [open, setOpen] = useState(false);
  return <PassDecision decisionId="d2" open={open} onOpenChange={setOpen} keys={false} />;
}

async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(ui));
  return { container, unmount: () => act(() => root.unmount()) };
}
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const buttonNamed = (root: Element, words: string) => [...root.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(words));

test("Pass on another workspace's decision lists that workspace's people without switching the window", async () => {
  const { container, unmount } = await mount(<Harness />);
  await click(buttonNamed(container, "Pass to"));
  const samvit = [...container.querySelectorAll("button")].find((b) => b.textContent?.endsWith("Samvit"));
  expect(samvit, "Samvit (Union) should be offered for a Union decision while the window is on Acme").toBeDefined();
  await click(samvit);
  await click(buttonNamed(container.querySelector("[data-decision-handoff-form=note]")!, "Pass"));
  expect(passed).toEqual([["d2", { kind: "user", id: "u9" }, ""]]);
  expect((useInboxStore.getState() as any).clientState.ui.active_team_id).toBe("t1");
  unmount();
});

test("Escalate on another workspace's decision reaches that workspace's admins", async () => {
  const { container, unmount } = await mount(<Harness />);
  await click(container.querySelector("[data-decision-escalate]"));
  const form = container.querySelector("[data-decision-handoff-form=escalate]")!;
  expect(form.textContent).toContain("Riley");
  unmount();
});
