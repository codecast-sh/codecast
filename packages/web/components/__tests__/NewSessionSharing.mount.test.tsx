// The new-session composer's sharing menu over what creationTeam answers for
// the folder: one trigger that names who sees the session, opening on the
// folder's default; a level pick lands on the stub row that
// createSessionFromStub folds into the create; Team session is one more row
// where the team has it on, and a level pick takes it back.
//
// Run: bun test components/__tests__/NewSessionSharing.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Node", "MutationObserver", "Event", "PointerEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "CustomEvent", "getComputedStyle", "DOMRect", "requestAnimationFrame", "cancelAnimationFrame"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
if (!(globalThis as any).ResizeObserver) (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
if (!(globalThis as any).PointerEvent) (globalThis as any).PointerEvent = (globalThis as any).MouseEvent;
if (!(dom.window as any).HTMLElement.prototype.scrollIntoView) (dom.window as any).HTMLElement.prototype.scrollIntoView = () => {};
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

let destination: any = null;
const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: () => ({ data: destination, error: undefined, retry() {} }),
}));
const { useInboxStore } = await import("../../store/inboxStore");
const { NewSessionSharing } = await import("../conversation/NewSessionSharing");

const STUB = "sharingmenustub1";
let root: Root;
const trigger = () => document.querySelector<HTMLElement>("[data-new-session-sharing]");
const words = () => trigger()?.textContent ?? null;
const state = () => trigger()?.dataset.newSessionSharing ?? null;
const render = () => act(async () => root.render(<NewSessionSharing conversationId={STUB} />));
const open = () => act(async () => {
  trigger()!.dispatchEvent(new (window as any).PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
});
const options = () => [...document.querySelectorAll<HTMLElement>("[data-share-option]")];
const rows = () => options().map((o) => o.dataset.shareOption);
const checked = () => options().filter((o) => o.getAttribute("aria-checked") === "true").map((o) => o.dataset.shareOption);
const pick = async (key: string) => {
  if (!options().length) await open();
  await act(async () => {
    options().find((o) => o.dataset.shareOption === key)!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
};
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
afterAll(() => closeDomWindow(dom));

test("the trigger names who sees it, opening on the folder's default", async () => {
  destination = team("full");
  await render();
  expect(words()).toBe("Acme · Full");
  destination = team("summary");
  await render();
  expect(words()).toBe("Acme · Summary");
  destination = team("private");
  await render();
  expect(words()).toBe("Only you");
  expect(state()).toBe("private");
  // An activity-only level is none of the three.
  destination = team("activity");
  await render();
  expect(words()).toBe("Acme · Activity only");
  await open();
  expect(checked()).toEqual([]);
});

test("the menu is the three levels, then Team session where the team has it on", async () => {
  destination = team("full");
  await render();
  await open();
  expect(rows()).toEqual(["private", "summary", "full", "team"]);
  expect(checked()).toEqual(["full"]);
});

test("the level rows are the share popover's own: its names and glyphs", async () => {
  const { TEAM_SHARE_MODES } = await import("../../lib/teamShareModes");
  destination = team("full", false);
  await render();
  await open();
  expect(options().map((o) => o.querySelector("span:nth-of-type(2)")?.textContent)).toEqual(TEAM_SHARE_MODES.map((m) => m.label));
  expect(options().map((o) => o.querySelector("svg path")?.getAttribute("d"))).toEqual(TEAM_SHARE_MODES.map((m) => m.icon));
});

test("no Team session row where the team has it off", async () => {
  destination = team("private", false);
  await render();
  await open();
  expect(rows()).toEqual(["private", "summary", "full"]);
  expect(checked()).toEqual(["private"]);
});

test("a level pick lands on the stub and shows", async () => {
  destination = team("full");
  await render();
  await pick("private");
  expect(row()._visibility).toBe("private");
  expect(words()).toBe("Only you");
  await pick("summary");
  expect(row()._visibility).toBe("summary");
  expect(words()).toBe("Acme · Summary");
});

test("Team session lands on the stub, and a level pick takes it back", async () => {
  destination = team("full");
  await render();
  await pick("team");
  expect(row()._team).toBe("team");
  expect(words()).toBe("Everyone on Acme");
  await open();
  expect(checked()).toEqual(["team"]);
  await pick("full");
  expect(row()._team).toBe("mine");
  expect(row()._visibility).toBe("full");
  expect(words()).toBe("Acme · Full");
});

test("a Team pick in a folder that no longer offers it stays visible", async () => {
  destination = team("full", false);
  useInboxStore.getState().setStubTeam(STUB, "team");
  await render();
  expect(words()).toBe("Everyone on Acme");
  await open();
  expect(rows()).toEqual(["private", "summary", "full", "team"]);
});

const ephemeralRow = () => document.querySelector<HTMLElement>('[data-launch-mode="ephemeral"]');
const pressEphemeral = async () => {
  if (!ephemeralRow()) await open();
  await act(async () => { ephemeralRow()!.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
};
const idle = (idle_ms: number | null) => useInboxStore.setState({ temporarySettings: idle_ms === null ? null : { idle_ms, default_idle_ms: 3_600_000 } } as any);

test("Ephemeral is the menu's last row: on, the trigger says only you and for how long, and the levels take no pick", async () => {
  destination = team("full");
  idle(3_600_000);
  await render();
  await pick("summary");
  await pressEphemeral();
  expect(row()._temporary).toBe(true);
  expect(words()).toBe("Only you · 1 hr");
  expect(state()).toBe("private");
  // The press keeps the menu open, so what it changed above is seen.
  expect(checked()).toEqual(["private"]);
  expect(options().every((o) => o.hasAttribute("data-disabled"))).toBe(true);
  expect(ephemeralRow()!.getAttribute("aria-checked")).toBe("true");
  // Off again, the earlier pick is back.
  await pressEphemeral();
  expect(row()._temporary).toBe(false);
  expect(words()).toBe("Acme · Summary");
});

test("the time follows the person's own limit, and none is named before it has loaded", async () => {
  destination = team("full");
  useInboxStore.getState().setStubTemporary(STUB, true);
  idle(null);
  await render();
  expect(words()).toBe("Only you");
  await act(async () => idle(4 * 3_600_000));
  expect(words()).toBe("Only you · 4 hr");
});

test("with no team to see it, Ephemeral is the whole menu", async () => {
  destination = null;
  idle(3_600_000);
  await render();
  expect(words()).toBe("Only you");
  await open();
  expect(rows()).toEqual([]);
  await pressEphemeral();
  expect(words()).toBe("Only you · 1 hr");
});

test("until the folder's team is known, nothing is said about who sees it", async () => {
  destination = undefined;
  await render();
  expect(words()).toBe("");
  await open();
  expect(ephemeralRow()).not.toBeNull();
});

test("a session that exists has no menu", async () => {
  destination = team("full");
  await act(async () => root.render(<NewSessionSharing conversationId="k17sharingconversationid00000000" />));
  expect(trigger()).toBeNull();
});
