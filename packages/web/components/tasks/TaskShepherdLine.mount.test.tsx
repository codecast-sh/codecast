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
const { toast } = await import("sonner");
const { useInboxStore } = await import("../../store/inboxStore");
const { TaskShepherdLine } = await import("./TaskShepherdLine");

const before = { shepherds: useInboxStore.getState().taskShepherds, conversations: useInboxStore.getState().conversations, sessions: useInboxStore.getState().sessions, me: useInboxStore.getState().currentUser };
afterAll(() => {
  useInboxStore.setState({ taskShepherds: before.shepherds, conversations: before.conversations, sessions: before.sessions, currentUser: before.me } as any);
  closeDomWindow(dom);
  restoreGlobals();
});

// What the line sends to the server: each action's name and arguments, and whether the server answers or refuses.
const sent: Array<{ action: string; args: unknown[] }> = [];
const server = { refuse: null as string | null };
const wire = () => useInboxStore.getState()._setDispatch(async (action: string, args: unknown[], _patches: unknown, result: unknown) => {
  sent.push({ action, args });
  if (server.refuse) throw new Error(`[Request ID: x] Server Error Uncaught Error: ${server.refuse} at handler (../convex/taskShepherd.ts:1:1)`);
  return result as any;
});
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };

const task = { _id: "t1", short_id: "ct-1", status: "open", conversation_ids: ["c1", "c2"] };
const world = (shepherd?: unknown) => { sent.length = 0; server.refuse = null; wire(); useInboxStore.setState({
  currentUser: { _id: "me" },
  conversations: { c1: { _id: "c1", is_own: true, title: "Queue work" }, c2: { _id: "c2", is_own: false, title: "Bo's session" } },
  sessions: { c1: { _id: "c1", title: "Queue work" }, c2: { _id: "c2", title: "Bo's session" } },
  taskShepherds: shepherd ? { t1: shepherd } : {},
  agentTasks: { trig1: { _id: "trig1", status: "paused" } },
} as any); };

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
  world({ ...base, state: "paused", waiting: 3 });
  m = await mount();
  expect(m.container.textContent).toContain("Paused, 3 things kept");
  m.root.unmount();
});

const mia = { who: "mia", where: "linear", what: "comment" };

test("what is kept is shown short with who and where, and the owner's press sends it", async () => {
  world({ _id: "t1", task_id: "t1", enabled: true, mine: true, state: "idle", waiting: 0, per_hour: 6, kept: [mia], session: { id: "c1", title: "Queue work" } });
  const { container, root } = await mount();
  expect(container.textContent).toContain("1 kept: mia, Linear");
  expect(container.textContent).not.toContain("a comment");
  await click(button(container, "Tell the session"));
  await settle();
  expect(sent).toEqual([{ action: "tellTaskShepherd", args: ["t1"] }]);
  // The line moves it into what waits at once.
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ waiting: 1, state: "waiting" });
  expect(useInboxStore.getState().taskShepherds.t1.kept).toBeUndefined();
  expect(container.textContent).toContain("1 thing waits");
  expect(button(container, "Tell the session")).toBeUndefined();
  root.unmount();
});

test("a teammate's view of a kept line has no press, and several kept are counted", async () => {
  world({ _id: "t1", task_id: "t1", enabled: true, mine: false, state: "idle", kept: [mia, { where: "kaneo", what: "edited" }], session: { id: "c1", title: "Queue work" } });
  const { container, root } = await mount();
  expect(container.textContent).toContain("2 kept: mia, Linear; Kaneo");
  expect(button(container, "Tell the session")).toBeUndefined();
  root.unmount();
});

test("a paused shepherd has a Resume press that resumes its trigger, and a teammate's has none", async () => {
  world({ _id: "t1", task_id: "t1", enabled: true, mine: true, state: "paused", waiting: 1, per_hour: 6, trigger_id: "trig1", session: { id: "c1", title: "Queue work" } });
  let m = await mount();
  expect(m.container.textContent).toContain("Paused, 1 thing kept");
  await click(button(m.container, "Resume"));
  await settle();
  expect(useInboxStore.getState().agentTasks.trig1.status).toBe("scheduled");
  expect(sent.map((x) => x.action)).toContain("triggerAction");
  m.root.unmount();
  world({ _id: "t1", task_id: "t1", enabled: true, mine: false, state: "paused", waiting: 1, session: { id: "c1", title: "Queue work" } });
  m = await mount();
  expect(button(m.container, "Resume")).toBeUndefined();
  m.root.unmount();
});

test("a shepherd that stopped by itself says why beside the button, a person's own stop says nothing", async () => {
  for (const [reason, words] of [["killed", "Its session was killed"], ["stopped", "Stopped"], ["access", "Access lost"], ["session", "Its session is gone"]] as const) {
    world({ _id: "t1", task_id: "t1", enabled: false, mine: false, state: "off", off_reason: reason });
    const m = await mount();
    expect(button(m.container, "Shepherd this task")).toBeTruthy();
    expect(m.container.textContent).toContain(words);
    m.root.unmount();
  }
  world({ _id: "t1", task_id: "t1", enabled: false, mine: false, state: "off", off_reason: "person" });
  const m = await mount();
  expect(m.container.textContent).toBe("Shepherd this task");
  m.root.unmount();
});

test("a teammate already has it: the server refuses, the paint is put back and the reason shown", async () => {
  world();
  const { container, root } = await mount();
  const toasts: string[] = [];
  const realError = toast.error;
  (toast as any).error = (message: string) => { toasts.push(message); };
  server.refuse = "Bo already shepherds ct-1: they turn it off first";
  await click(button(container, "Shepherd this task"));
  await click(button(container, "Queue work"));
  await settle();
  (toast as any).error = realError;
  expect(sent[0]).toEqual({ action: "setTaskShepherd", args: ["t1", "c1", true, { title: "Queue work" }] });
  expect(useInboxStore.getState().taskShepherds.t1).toBeUndefined();
  expect(toasts).toEqual(["Bo already shepherds ct-1: they turn it off first"]);
  expect(button(container, "Shepherd this task")).toBeTruthy();
  root.unmount();
});

test("a refused turn-off puts a running row back too", async () => {
  const row = { _id: "t1", task_id: "t1", enabled: true, mine: true, state: "idle", waiting: 0, per_hour: 6, session: { id: "c1", title: "Queue work" } };
  world(row);
  const { container, root } = await mount();
  const realError = toast.error;
  (toast as any).error = () => {};
  server.refuse = "Task not found";
  await click(button(container, "Stop"));
  await settle();
  (toast as any).error = realError;
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ enabled: true, state: "idle" });
  root.unmount();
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
