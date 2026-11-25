// The new-session audience switch over what creationTeam answers for the
// folder: it offers only the choices that change who sees the session, and a
// press lands on the stub row that createSessionFromStub folds into the create.
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

let destination: any = null;
mock.module("../../hooks/useQueryNoThrow", () => ({
  useQueryNoThrow: () => ({ data: destination, error: undefined, retry() {} }),
}));
const { useInboxStore } = await import("../../store/inboxStore");
const { TeamSessionSwitch } = await import("../conversation/TeamSessionSwitch");

const STUB = "teamswitchstub1";
let root: Root;
const text = () => document.body.textContent ?? "";
const segments = () => [...document.querySelectorAll("[role=radio]")].map((b) => b.textContent);
const checked = () => document.querySelector("[aria-checked=true]")?.textContent;
const render = () => act(async () => root.render(<TeamSessionSwitch conversationId={STUB} />));
const click = (label: string) => act(async () => {
  [...document.querySelectorAll("button")].find((b) => b.textContent === label)!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
});
const stubAudience = () => (useInboxStore.getState().sessions[STUB] as any)?._team;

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

test("a folder nobody else sees draws nothing: the session is already private", async () => {
  destination = { team_id: "t1", team_name: "Acme", team_sessions: false, shared: false };
  await render();
  expect(text()).toBe("");
});

test("a sharing folder defaults to Shared and Private locks the stub", async () => {
  destination = { team_id: "t1", team_name: "Acme", team_sessions: false, shared: true };
  await render();
  expect(segments()).toEqual(["Private", "Shared"]);
  expect(checked()).toBe("Shared");
  expect(text()).toContain("Visible to Acme");
  await click("Private");
  expect(stubAudience()).toBe("private");
  expect(checked()).toBe("Private");
  expect(text()).toContain("Only you");
  await click("Shared");
  expect(stubAudience()).toBe("mine");
});

test("with team sessions on, all three choices show", async () => {
  destination = { team_id: "t1", team_name: "Acme", team_sessions: true, shared: true };
  await render();
  expect(segments()).toEqual(["Private", "Shared", "Team"]);
  await click("Team");
  expect(stubAudience()).toBe("team");
  expect(text()).toContain("Everyone on Acme");
});

test("team sessions on in a non-sharing folder: Private or Team, Private by default", async () => {
  destination = { team_id: "t1", team_name: "Acme", team_sessions: true, shared: false };
  await render();
  expect(segments()).toEqual(["Private", "Team"]);
  expect(checked()).toBe("Private");
});
