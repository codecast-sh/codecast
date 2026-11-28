// The new-session audience chip over what creationTeam answers for the
// folder: the chip names the outcome, the popover's ladder opens on the
// folder's default, offers Team only where Team sessions are on, and a pick
// (or the New project switch) lands on the stub row createSessionFromStub
// folds into the create.
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { replaceGlobals } from "../../test-helpers/globals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
// Radix's popover reaches for jsdom's element and event classes off the global (sharePopover.mount.test).
const domClasses = Object.fromEntries(
  Object.getOwnPropertyNames(dom.window)
    .filter((k) => /^(HTML\w*Element|SVG\w*Element|\w*Event|Element|Node|NodeFilter|MutationObserver|DocumentFragment|Text|Range|Selection)$/.test(k))
    .map((k) => [k, (dom.window as any)[k]]),
);
const restoreGlobals = replaceGlobals({
  ...domClasses,
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(dom.window as any).ResizeObserver = (globalThis as any).ResizeObserver;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

let destination: any = null;
const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: () => ({ data: destination, error: undefined, retry() {} }),
}));
const { useInboxStore } = await import("../../store/inboxStore");
const { NewSessionAudience } = await import("../conversation/NewSessionAudience");

const STUB = "audiencechipstub1";
let root: Root;
const chip = () => document.querySelector("[data-new-session-audience]");
const steps = () => [...document.querySelectorAll("[role=radio]")].map((b) => b.textContent);
const checked = () => document.querySelector("[role=radio][aria-checked=true]")?.textContent ?? null;
const click = (el: Element | null | undefined) => act(async () => { el!.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
const step = (label: string) => [...document.querySelectorAll("[role=radio]")].find((b) => b.textContent === label);
const render = () => act(async () => root.render(<NewSessionAudience conversationId={STUB} />));
const open = async () => { await render(); await click(chip()); };
const row = () => useInboxStore.getState().sessions[STUB] as any;
const team = (visibility: string, team_sessions = true) => ({ team_id: "t1", team_name: "Acme", team_sessions, visibility });

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  useInboxStore.setState({
    sessions: { ...useInboxStore.getState().sessions, [STUB]: { _id: STUB, session_id: STUB, updated_at: 1, agent_type: "claude_code", project_path: "/tmp/proj", message_count: 0 } as any },
  } as any);
});
afterEach(async () => {
  await act(async () => root.unmount());
  const sessions = { ...useInboxStore.getState().sessions };
  delete (sessions as any)[STUB];
  useInboxStore.setState({ sessions } as any);
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("the chip names the folder's default", async () => {
  destination = team("full");
  await render();
  expect(chip()?.textContent).toContain("Acme · Full");
  destination = team("private");
  await render();
  expect(chip()?.textContent).toContain("Only me");
  destination = team("activity");
  await render();
  expect(chip()?.textContent).toContain("Acme · Activity");
});

test("the ladder offers Team only where Team sessions are on", async () => {
  destination = team("full", false);
  await open();
  expect(steps()).toEqual(["Only me", "Summary", "Full"]);
  expect(checked()).toBe("Full");
});

test("a pick lands on the stub and the chip follows", async () => {
  destination = team("full");
  await open();
  expect(steps()).toEqual(["Only me", "Summary", "Full", "Team"]);
  await click(step("Only me"));
  expect(row()._audience).toBe("private");
  expect(chip()?.textContent).toContain("Only me");
  await click(step("Team"));
  expect(row()._audience).toBe("team");
  expect(chip()?.textContent).toContain("Acme team");
});

test("New project rides the same popover and shows on the chip", async () => {
  destination = team("summary");
  await open();
  await click(document.querySelector("[role=switch]"));
  expect(row()._newProject).toBe(true);
  expect(chip()?.textContent).toContain("new project");
});

test("no team and already in a project: nothing to choose", async () => {
  destination = null;
  useInboxStore.setState({ sessions: { ...useInboxStore.getState().sessions, [STUB]: { ...row(), project_id: "p1" } } } as any);
  await render();
  expect(chip()).toBeNull();
});

test("while the answer is on its way the chip claims nothing", async () => {
  destination = undefined;
  await render();
  expect(chip()).toBeNull();
});
