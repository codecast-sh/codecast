import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// The feeder is the server's: the line reads the store, which these tests fill.
const feeder = { ref: "" as string | null | undefined };
const realFeeder = { ...(await import("../../hooks/useSyncTaskShepherd")) };
mock.module("../../hooks/useSyncTaskShepherd", () => ({ ...realFeeder, useSyncTaskShepherd: (ref: string | null | undefined) => { feeder.ref = ref; return { ready: true }; } }));
const realPill = { ...(await import("../EntityIdPill")) };
mock.module("../EntityIdPill", () => ({ ...realPill, EntityIdPill: ({ id, fallback }: any) => <span data-pill={id}>{fallback}</span> }));
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { TaskShepherdLine } = await import("./TaskShepherdLine");

const before = { shepherds: useInboxStore.getState().taskShepherds, conversations: useInboxStore.getState().conversations, sessions: useInboxStore.getState().sessions, me: useInboxStore.getState().currentUser };
afterAll(() => {
  useInboxStore.setState({ taskShepherds: before.shepherds, conversations: before.conversations, sessions: before.sessions, currentUser: before.me } as any);
  closeDomWindow(dom);
  restoreGlobals();
});

const task = { _id: "t1", short_id: "ct-1", status: "open", conversation_ids: ["c1", "c2"] };
const world = (shepherd?: unknown) => useInboxStore.setState({
  currentUser: { _id: "me" },
  conversations: { c1: { _id: "c1", is_own: true, title: "Queue work" }, c2: { _id: "c2", is_own: false, title: "Bo's session" } },
  sessions: { c1: { _id: "c1", title: "Queue work" }, c2: { _id: "c2", title: "Bo's session" } },
  taskShepherds: shepherd ? { t1: shepherd } : {},
} as any);

async function mount(t: unknown = task) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => { root.render(<TaskShepherdLine task={t as any} />); });
  return { container, root };
}
const click = async (el: Element | null | undefined) => { await act(async () => { el!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); };
const button = (container: HTMLElement, text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === text);

test("a person with a session on the task picks it, and the line paints at once", async () => {
  world();
  const { container, root } = await mount();
  expect(feeder.ref).toBe("ct-1");
  // Only the viewer's own session is offered.
  await click(button(container, "Shepherd this task"));
  expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Shepherd this task", "Queue work"]);
  await click(button(container, "Queue work"));
  expect(container.textContent).toContain("Shepherd");
  expect(container.querySelector("[data-pill=c1]")).toBeTruthy();
  expect(container.textContent).toContain("Waiting for an answer");
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ enabled: true, mine: true, session: { id: "c1" } });
  root.unmount();
});

test("stopping paints it off, and the line offers to start again", async () => {
  world({ _id: "t1", task_id: "t1", enabled: true, mine: true, state: "idle", waiting: 0, per_hour: 6, session: { id: "c1", title: "Queue work" } });
  const { container, root } = await mount();
  await click(button(container, "Stop"));
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ enabled: false, off_reason: "person" });
  expect(button(container, "Shepherd this task")).toBeTruthy();
  root.unmount();
});

test("each state says what happens next, and the limit says the number", async () => {
  const base = { _id: "t1", task_id: "t1", enabled: true, mine: true, per_hour: 6, session: { id: "c1", title: "Queue work" } };
  world({ ...base, state: "waiting", waiting: 2 });
  let m = await mount();
  expect(m.container.textContent).toContain("2 things wait");
  m.root.unmount();
  world({ ...base, state: "limited", waiting: 1, limited_until: Date.now() + 600_000 });
  m = await mount();
  expect(m.container.textContent).toContain("Held until");
  expect(m.container.textContent).toContain("At most 6 messages an hour");
  m.root.unmount();
  world({ ...base, state: "paused", waiting: 3, kept: "a comment is kept for the next briefing" });
  m = await mount();
  expect(m.container.textContent).toContain("Paused, 3 things kept");
  expect(m.container.textContent).toContain("kept for the next briefing");
  m.root.unmount();
});

test("a teammate sees that it is shepherded, not by what, and cannot stop it", async () => {
  world({ _id: "t1", task_id: "t1", enabled: true, mine: false });
  const { container, root } = await mount();
  expect(container.textContent).toContain("A teammate's session");
  expect(button(container, "Stop")).toBeUndefined();
  expect(container.querySelector("[data-pill]")).toBeNull();
  root.unmount();
});

test("a finished task, or one with no session of the viewer's on it, offers nothing", async () => {
  world();
  let m = await mount({ ...task, status: "done" });
  expect(m.container.innerHTML).toBe("");
  m.root.unmount();
  m = await mount({ ...task, conversation_ids: ["c2"] });
  expect(m.container.innerHTML).toBe("");
  m.root.unmount();
});
