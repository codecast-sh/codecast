// The new-session composer's private switch over what creationTeam answers for
// the folder: drawn only where the folder would show the session to the team,
// hidden for a Team pick, and a press lands on the stub row that
// createSessionFromStub folds into the create.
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
const realQuery = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: () => ({ data: destination, error: undefined, retry() {} }),
}));
const { useInboxStore } = await import("../../store/inboxStore");
const { NewSessionPrivateToggle } = await import("../conversation/sessionControls");

const STUB = "privatetogglestub1";
let root: Root;
const toggle = () => document.querySelector("[role=switch]");
const render = () => act(async () => root.render(<NewSessionPrivateToggle conversation={{ _id: STUB } as any} />));
const press = () => act(async () => { toggle()!.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
const row = () => useInboxStore.getState().sessions[STUB] as any;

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

test("a folder that keeps sessions private draws no switch", async () => {
  destination = { team_id: "t1", team_name: "Acme", team_sessions: true, shared: false };
  await render();
  expect(toggle()).toBeNull();
});

test("a sharing folder offers the switch, off, and a press marks the stub private", async () => {
  destination = { team_id: "t1", team_name: "Acme", team_sessions: false, shared: true };
  await render();
  expect(toggle()?.textContent).toBe("private");
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  await press();
  expect(row()._private).toBe(true);
  expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  await press();
  expect(row()._private).toBeUndefined();
});

test("a Team pick hides it", async () => {
  destination = { team_id: "t1", team_name: "Acme", team_sessions: true, shared: true };
  useInboxStore.getState().setStubTeam(STUB, "team");
  await render();
  expect(toggle()).toBeNull();
});
