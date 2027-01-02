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
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event,
  FocusEvent: dom.window.FocusEvent,
  PointerEvent: (dom.window as any).PointerEvent ?? dom.window.MouseEvent,
  CustomEvent: dom.window.CustomEvent,
  DOMRect: dom.window.DOMRect,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
// The feeder is the server's: the surfaces read the store, which these tests fill.
const feeder = { ref: "" as string | null | undefined };
const realFeeder = { ...(await import("../../hooks/useSyncTaskShepherd")) };
mock.module("../../hooks/useSyncTaskShepherd", () => ({ ...realFeeder, useSyncTaskShepherd: (ref: string | null | undefined) => { feeder.ref = ref; return { ready: true }; } }));
const realPill = { ...(await import("../EntityIdPill")) };
mock.module("../EntityIdPill", () => ({ ...realPill, EntityIdPill: ({ id, fallback }: any) => <span data-pill={id}>{fallback}</span> }));
const { createRoot } = await import("react-dom/client");
const { toast } = await import("sonner");
const { useInboxStore } = await import("../../store/inboxStore");
const { TaskShepherdLine } = await import("./TaskShepherdLine");
const { TaskShepherdMark } = await import("./ShepherdMark");
const { TaskShepherdMenuItem } = await import("./TaskShepherdMenuItem");
const { ShepherdKeptAction } = await import("./ShepherdKeptAction");

const before = { shepherds: useInboxStore.getState().taskShepherds, conversations: useInboxStore.getState().conversations, sessions: useInboxStore.getState().sessions, me: useInboxStore.getState().currentUser, agentTasks: useInboxStore.getState().agentTasks };
afterAll(() => {
  useInboxStore.setState({ taskShepherds: before.shepherds, conversations: before.conversations, sessions: before.sessions, currentUser: before.me, agentTasks: before.agentTasks } as any);
  closeDomWindow(dom);
  restoreGlobals();
});

// What is sent to the server (each action's name and arguments), and whether the server answers or refuses.
const sent: Array<{ action: string; args: unknown[] }> = [];
const server = { refuse: null as string | null, answer: undefined as unknown, gate: null as Promise<void> | null };
const wire = () => useInboxStore.getState()._setDispatch(async (action: string, args: unknown[], _patches: unknown, result: unknown) => {
  sent.push({ action, args });
  if (server.gate) await server.gate;
  if (server.refuse) throw new Error(`[Request ID: x] Server Error Uncaught Error: ${server.refuse} at handler (../convex/taskShepherd.ts:1:1)`);
  return (server.answer !== undefined ? server.answer : result) as any;
});
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };

const task = { _id: "t1", short_id: "ct-1", status: "open", conversation_ids: ["c1", "c2"] };
const SESSION = { id: "c1", title: "Queue work" };
const base = { _id: "t1", task_id: "t1", enabled: true, mine: true, per_hour: 6, session: SESSION };
const world = (shepherd?: unknown) => { sent.length = 0; server.refuse = null; server.answer = undefined; server.gate = null; wire(); useInboxStore.setState({
  currentUser: { _id: "me" },
  conversations: { c1: { _id: "c1", is_own: true, title: "Queue work" }, c2: { _id: "c2", is_own: false, title: "Bo's session" }, c3: { _id: "c3", is_own: true, title: "Second" } },
  sessions: { c1: { _id: "c1", title: "Queue work" }, c2: { _id: "c2", title: "Bo's session" }, c3: { _id: "c3", title: "Second" } },
  taskShepherds: shepherd ? { t1: shepherd } : {},
  agentTasks: { trig1: { _id: "trig1", status: "paused" } },
} as any); };

async function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return { container, root, done: () => { root.unmount(); container.remove(); } };
}
const click = async (el: Element | null | undefined) => { await act(async () => { el!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); };
const open = async (el: Element | null | undefined) => { await act(async () => { el!.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0 })); }); };
const mark = (c: HTMLElement) => c.querySelector("[data-shepherd-mark]") as HTMLElement | null;
const item = (text: string) => [...document.body.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.startsWith(text));
const button = (c: HTMLElement, text: string) => [...c.querySelectorAll("button")].find((b) => b.textContent === text);
const Row = ({ id = "c1" }: { id?: string }) => <TaskShepherdMark taskId="t1" sessionId={id} />;
const mia = { who: "mia", where: "linear", what: "comment", why: "unnamed", comment_id: "k1" };
const edit = { where: "linear", what: "edited", why: "unnamed" };

test("on and all is well: the session's own row carries one mark, with no word, and no other row does", async () => {
  world({ ...base, state: "idle", waiting: 0 });
  const m = await mount(<div><Row /><Row id="c2" /></div>);
  expect(m.container.querySelectorAll("[data-shepherd-mark]").length).toBe(1);
  expect(m.container.textContent).toBe("");
  expect(mark(m.container)!.getAttribute("aria-label")).toBe("Waiting for an answer");
  m.done();
});

test("how the messages travel is the hover: waiting, sent, read, held, paused", async () => {
  const hovers: Array<[Record<string, unknown>, string]> = [
    [{ state: "waiting", waiting: 2 }, "2 things wait"],
    [{ state: "sent", waiting: 1 }, "Message sent, not read yet"],
    [{ state: "told", waiting: 0 }, "Last message read"],
    [{ state: "limited", waiting: 3, limited_until: Date.now() + 600_000 }, "Held until"],
    [{ state: "paused", waiting: 3 }, "Paused, 3 things kept"],
  ];
  for (const [fields, words] of hovers) {
    world({ ...base, ...fields });
    const m = await mount(<Row />);
    expect(mark(m.container)!.getAttribute("aria-label")).toContain(words);
    expect(m.container.textContent).toBe("");
    m.done();
  }
  world({ ...base, state: "limited", waiting: 1, limited_until: Date.now() + 600_000 });
  const m = await mount(<Row />);
  expect(mark(m.container)!.getAttribute("aria-label")).toContain("At most 6 messages an hour");
  m.done();
});

test("paused looks paused, the rest look alike", async () => {
  world({ ...base, state: "paused", waiting: 1 });
  let m = await mount(<Row />);
  expect(mark(m.container)!.getAttribute("data-shepherd-mark")).toBe("paused");
  m.done();
  world({ ...base, state: "waiting", waiting: 1 });
  m = await mount(<Row />);
  expect(mark(m.container)!.getAttribute("data-shepherd-mark")).toBe("on");
  m.done();
});

test("the mark's menu has Stop shepherding, and it paints it off and asks the server", async () => {
  world({ ...base, state: "idle", waiting: 0 });
  const m = await mount(<Row />);
  await open(mark(m.container));
  expect([...document.body.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent)).toEqual(["Stop shepherding"]);
  await click(item("Stop shepherding"));
  await settle();
  expect(sent).toEqual([{ action: "setTaskShepherd", args: ["t1", null, false] }]);
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ enabled: false, off_reason: "person" });
  expect(m.container.querySelector("[data-shepherd-mark]")).toBeNull();
  m.done();
});

test("paused has Resume shepherding and Stop shepherding in the menu, and Resume resumes the trigger", async () => {
  world({ ...base, state: "paused", waiting: 1, trigger_id: "trig1" });
  const m = await mount(<Row />);
  await open(mark(m.container));
  expect([...document.body.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent)).toEqual(["Resume shepherding", "Stop shepherding"]);
  await click(item("Resume shepherding"));
  await settle();
  expect(useInboxStore.getState().agentTasks.trig1.status).toBe("scheduled");
  expect(sent.map((x) => x.action)).toContain("triggerAction");
  m.done();
});

test("kept changes are a hover line and one item that sends only those", async () => {
  world({ ...base, state: "idle", waiting: 0, kept: [mia, edit, { ...edit, what: "reopened" }] });
  const m = await mount(<Row />);
  expect(mark(m.container)!.getAttribute("aria-label")).toContain("2 changes kept, not sent yet");
  await open(mark(m.container));
  expect(item("Send 2 kept changes")).toBeTruthy();
  await click(item("Send 2 kept changes"));
  await settle();
  expect(sent).toEqual([{ action: "tellTaskShepherd", args: ["t1", { changes: true }] }]);
  // The comment stays kept, the changes now wait.
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ waiting: 2, state: "waiting", kept: [mia] });
  m.done();
});

test("a shepherd that stopped by itself is one quiet mark with the reason on hover and nothing to press", async () => {
  for (const [reason, words] of [["killed", "its session was killed"], ["stopped", "its trigger was stopped"], ["access", "can no longer open the task"], ["session", "its session is gone"]] as const) {
    world({ ...base, enabled: false, state: "off", off_reason: reason });
    const m = await mount(<Row />);
    expect(mark(m.container)!.getAttribute("aria-label")).toContain(words);
    expect(m.container.querySelector("button")).toBeNull();
    expect(m.container.textContent).toBe("");
    m.done();
  }
  // A person's own stop and the task's own end say nothing.
  for (const reason of ["person", "done", "dropped"]) {
    world({ ...base, enabled: false, state: "off", off_reason: reason });
    const m = await mount(<Row />);
    expect(m.container.innerHTML).toBe("");
    m.done();
  }
});

test("a teammate who cannot open the session sees the lone mark and A teammate's session on hover, nothing else", async () => {
  world({ _id: "t1", task_id: "t1", enabled: true, mine: false });
  const m = await mount(<TaskShepherdLine task={task} shown={["c1"]} />);
  expect(feeder.ref).toBe("ct-1");
  expect(mark(m.container)!.getAttribute("aria-label")).toBe("A teammate's session");
  expect(m.container.textContent).toBe("");
  expect(m.container.querySelector("button")).toBeNull();
  m.done();
});

test("the short line stays only when the session is not named on the page", async () => {
  world({ ...base, state: "idle", waiting: 0 });
  let m = await mount(<TaskShepherdLine task={task} shown={["c1", "c2"]} />);
  expect(m.container.innerHTML).toBe("");
  m.done();
  m = await mount(<TaskShepherdLine task={task} shown={["c2"]} />);
  expect(m.container.querySelector("[data-pill=c1]")).toBeTruthy();
  expect(mark(m.container)).toBeTruthy();
  expect(m.container.textContent).toBe("Queue work");
  m.done();
  // Nothing to say (no shepherd, a person's stop) draws no line at all.
  world();
  m = await mount(<TaskShepherdLine task={task} shown={[]} />);
  expect(m.container.innerHTML).toBe("");
  m.done();
  world({ ...base, enabled: false, state: "off", off_reason: "person" });
  m = await mount(<TaskShepherdLine task={task} shown={[]} />);
  expect(m.container.innerHTML).toBe("");
  m.done();
});

test("a teammate with the session open sees the mark on its row and no menu", async () => {
  world({ ...base, mine: false, state: "waiting", waiting: 1, kept: [mia] });
  const m = await mount(<Row />);
  expect(mark(m.container)!.tagName).toBe("SPAN");
  expect(mark(m.container)!.getAttribute("aria-label")).not.toContain("kept");
  m.done();
});

test("turning it on is an item in the task's menu: one session turns it on at once", async () => {
  world();
  const m = await mount(<TaskShepherdMenuItem task={{ ...task, conversation_ids: ["c1", "c2"] }} />);
  await click(button(m.container, "Shepherd this task"));
  await settle();
  expect(sent).toEqual([{ action: "setTaskShepherd", args: ["t1", "c1", true, { title: "Queue work" }] }]);
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ enabled: true, mine: true, session: { id: "c1" } });
  m.done();
});

test("several sessions: one item, Shepherd with, and the choice is a second step", async () => {
  world();
  const m = await mount(<TaskShepherdMenuItem task={{ ...task, conversation_ids: ["c1", "c3"] }} />);
  expect([...m.container.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Shepherd with"]);
  await click(button(m.container, "Shepherd with"));
  expect([...m.container.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Shepherd with", "Queue work", "Second"]);
  await click(button(m.container, "Second"));
  await settle();
  expect(sent[0]).toEqual({ action: "setTaskShepherd", args: ["t1", "c3", true, { title: "Second" }] });
  m.done();
});

test("no item for a finished task, for no session of the viewer's, or for a shepherd already on", async () => {
  world();
  let m = await mount(<TaskShepherdMenuItem task={{ ...task, status: "done" }} />);
  expect(m.container.innerHTML).toBe("");
  m.done();
  m = await mount(<TaskShepherdMenuItem task={{ ...task, conversation_ids: ["c2"] }} />);
  expect(m.container.innerHTML).toBe("");
  m.done();
  world({ ...base, state: "idle", waiting: 0 });
  m = await mount(<TaskShepherdMenuItem task={task} />);
  expect(m.container.innerHTML).toBe("");
  m.done();
});

test("a teammate already has it: the server refuses, the paint is put back and the reason shown", async () => {
  world();
  const m = await mount(<TaskShepherdMenuItem task={{ ...task, conversation_ids: ["c1"] }} />);
  const toasts: string[] = [];
  const realError = toast.error;
  (toast as any).error = (message: string) => { toasts.push(message); };
  server.refuse = "Bo already shepherds ct-1: they turn it off first";
  await click(button(m.container, "Shepherd this task"));
  await settle();
  (toast as any).error = realError;
  expect(useInboxStore.getState().taskShepherds.t1).toBeUndefined();
  expect(toasts).toEqual(["Bo already shepherds ct-1: they turn it off first"]);
  m.done();
});

test("a kept comment carries one action, with why it was kept in its tooltip and aria-label, and the press sends that comment", async () => {
  world({ ...base, state: "idle", waiting: 0, kept: [mia, { ...mia, comment_id: "k2", who: "noor", where: "github", why: "role" }] });
  const m = await mount(<div><ShepherdKeptAction taskId="t1" commentId="k1" /><ShepherdKeptAction taskId="t1" commentId="k9" /></div>);
  const press = button(m.container, "Tell the session")!;
  expect(m.container.querySelectorAll("button").length).toBe(1);
  expect(press.getAttribute("aria-label")).toBe("Tell the session. Linear did not say who wrote it, so it did not wake the session");
  await click(press);
  await settle();
  expect(sent).toEqual([{ action: "tellTaskShepherd", args: ["t1", { comment_id: "k1" }] }]);
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ waiting: 1, kept: [{ comment_id: "k2" }] });
  expect(m.container.innerHTML).toBe("<div></div>");
  m.done();
  world({ ...base, state: "idle", waiting: 0, kept: [{ ...mia, why: "role", where: "github" }] });
  const again = await mount(<ShepherdKeptAction taskId="t1" commentId="k1" />);
  expect(button(again.container, "Tell the session")!.getAttribute("aria-label")).toBe("Tell the session. GitHub did not say they may act on this task, so it did not wake the session");
  again.done();
});

test("a teammate's view of a kept comment has no action", async () => {
  world({ ...base, mine: false, state: "idle", kept: [mia] });
  const m = await mount(<ShepherdKeptAction taskId="t1" commentId="k1" />);
  expect(m.container.innerHTML).toBe("");
  m.done();
});

test("a refused press puts the kept comment back", async () => {
  world({ ...base, state: "idle", waiting: 0, kept: [mia] });
  const m = await mount(<ShepherdKeptAction taskId="t1" commentId="k1" />);
  const realError = toast.error;
  (toast as any).error = () => {};
  server.refuse = "Only the person who turned the shepherd on can tell its session";
  await click(button(m.container, "Tell the session"));
  await settle();
  (toast as any).error = realError;
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ waiting: 0, kept: [mia] });
  m.done();
});

const wait = async (ms: number) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
const tip = () => [...document.body.querySelectorAll("[data-radix-popper-content-wrapper]")].map((e) => e.textContent).join("|");
const focus = async (el: Element) => { await act(async () => { (el as HTMLElement).focus(); }); await wait(450); };

test("the hover is the app's tooltip, not the browser's title: it shows on focus, with the same words in aria-label", async () => {
  world({ ...base, state: "waiting", waiting: 2 });
  const m = await mount(<Row />);
  expect(mark(m.container)!.hasAttribute("title")).toBe(false);
  expect(mark(m.container)!.getAttribute("aria-label")).toBe("2 things wait");
  await focus(mark(m.container)!);
  expect(tip()).toContain("2 things wait");
  m.done();
});

test("a press on the mark opens the menu and hides the tooltip, and the tooltip stays away while the menu is open", async () => {
  world({ ...base, state: "idle", waiting: 0 });
  const m = await mount(<Row />);
  await focus(mark(m.container)!);
  expect(tip()).toContain("Waiting for an answer");
  await open(mark(m.container));
  await wait(50);
  expect(document.body.querySelectorAll('[role="menuitem"]').length).toBeGreaterThan(0);
  expect(tip()).not.toContain("Waiting for an answer");
  // Focus coming back to the mark while the menu is open opens the tooltip's state, and it stays shut over the menu.
  await act(async () => { (document.activeElement as HTMLElement | null)?.blur(); document.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true })); });
  await focus(mark(m.container)!);
  expect(document.body.querySelectorAll('[role="menuitem"]').length).toBeGreaterThan(0);
  expect(tip()).not.toContain("Waiting for an answer");
  m.done();
});

test("a mark turned off by itself and a teammate's mark show in the tooltip too, and the kept action tells why it was kept", async () => {
  world({ ...base, enabled: false, off_reason: "stopped", state: "off" });
  let m = await mount(<Row />);
  expect(mark(m.container)!.hasAttribute("title")).toBe(false);
  await focus(mark(m.container)!);
  expect(tip()).toContain("Off: its trigger was stopped");
  m.done();
  world({ ...base, state: "idle", waiting: 0, kept: [mia] });
  m = await mount(<ShepherdKeptAction taskId="t1" commentId="k1" />);
  const press = button(m.container, "Tell the session")!;
  expect(press.hasAttribute("title")).toBe(false);
  await focus(press);
  expect(tip()).toContain("Linear did not say who wrote it, so it did not wake the session");
  m.done();
});

test("on, paused and off are three shapes: the radio, a pause sign and the radio with a slash, and only pause has a color", async () => {
  const shapes: Record<string, { svg: string; slash: boolean; color: boolean }> = {};
  for (const [look, fields] of [["on", { state: "idle" }], ["paused", { state: "paused", waiting: 1 }], ["off", { enabled: false, off_reason: "killed", state: "off" }]] as const) {
    world({ ...base, ...fields });
    const m = await mount(<Row />);
    const svg = mark(m.container)!.querySelector("svg")!;
    shapes[look] = { svg: svg.innerHTML, slash: svg.innerHTML.includes("M3 3l18 18"), color: /yellow|cyan|red|green/.test(svg.getAttribute("class") ?? "") };
    m.done();
  }
  expect(new Set(Object.values(shapes).map((x) => x.svg)).size).toBe(3);
  expect(shapes.off.slash).toBe(true);
  expect(shapes.on.slash).toBe(false);
  expect(shapes.paused.slash).toBe(false);
  expect([shapes.on.color, shapes.off.color, shapes.paused.color]).toEqual([false, false, true]);
});

test("a tracker is named as the app names it everywhere, Jira included", async () => {
  world({ ...base, state: "idle", waiting: 0, kept: [{ ...mia, where: "jira" }] });
  const m = await mount(<ShepherdKeptAction taskId="t1" commentId="k1" />);
  expect(button(m.container, "Tell the session")!.getAttribute("aria-label")).toContain("Jira did not say who wrote it");
  m.done();
});

test("a press the server found nothing for (told 0) puts the row back, and only while it is still the painted one", async () => {
  world({ ...base, state: "idle", waiting: 0, kept: [mia] });
  const m = await mount(<ShepherdKeptAction taskId="t1" commentId="k1" />);
  server.answer = { ...base, told: 0 };
  await click(button(m.container, "Tell the session"));
  await settle();
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ waiting: 0, kept: [mia] });
  m.done();
  // A row the server pushed meanwhile is newer than the paint: it is not ours to undo.
  world({ ...base, state: "idle", waiting: 0, kept: [mia] });
  const again = await mount(<ShepherdKeptAction taskId="t1" commentId="k1" />);
  server.answer = { ...base, told: 0 };
  let open!: () => void;
  server.gate = new Promise<void>((r) => { open = r; });
  const pushed = { ...base, state: "waiting", waiting: 3 };
  await click(button(again.container, "Tell the session"));
  useInboxStore.setState({ taskShepherds: { t1: pushed } } as any);
  open();
  await settle();
  expect(useInboxStore.getState().taskShepherds.t1).toEqual(pushed);
  again.done();
  // And a press that moved something keeps its paint.
  world({ ...base, state: "idle", waiting: 0, kept: [mia] });
  const moved = await mount(<ShepherdKeptAction taskId="t1" commentId="k1" />);
  server.answer = { ...base, told: 1 };
  await click(button(moved.container, "Tell the session"));
  await settle();
  expect(useInboxStore.getState().taskShepherds.t1).toMatchObject({ waiting: 1 });
  moved.done();
});

test("a click on a mark that has no menu does not follow the row's link, for off and for a teammate's", async () => {
  for (const fields of [{ enabled: false, off_reason: "killed", state: "off" }, { mine: false, state: "idle" }]) {
    world({ ...base, ...fields });
    let reached = false;
    const m = await mount(<div onClick={() => { reached = true; }}><Row /></div>);
    const event = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { mark(m.container)!.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(reached).toBe(false);
    m.done();
  }
});

test("a session the person only steers (the detail row says is_own, the account is another's) is not offered, since the server refuses it", async () => {
  world();
  useInboxStore.setState({ conversations: { c1: { _id: "c1", is_own: true, user_id: "someone-else", title: "Assigned to me" } } } as any);
  const m = await mount(<TaskShepherdMenuItem task={{ ...task, conversation_ids: ["c1"] }} />);
  expect(m.container.textContent).toBe("");
  m.done();
  useInboxStore.setState({ conversations: { c1: { _id: "c1", is_own: true, user_id: "me", title: "Mine" } } } as any);
  const mine = await mount(<TaskShepherdMenuItem task={{ ...task, conversation_ids: ["c1"] }} />);
  expect(mine.container.textContent).toContain("Shepherd this task");
  mine.done();
});
