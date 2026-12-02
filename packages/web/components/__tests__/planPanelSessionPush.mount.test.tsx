import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

mock.module("sonner", () => ({
  toast: Object.assign(() => 1, { error: () => 1, info: () => 1, success: () => 1, warning: () => 1, dismiss: () => {}, loading: () => 1, custom: () => 1, promise: (p: any) => p }),
  Toaster: () => null,
}));
import * as navigation from "next/navigation";
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/plans/pl-900",
  useSearchParams: () => new URLSearchParams(),
}));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { MemoryRouter } from "react-router";
import { useInboxStore } from "../../store/inboxStore";
import { applyCollectionFeed } from "../../hooks/useSyncCollection";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

const { PlanDetailPanel } = await import("../PlanDetailPanel");

// ct-104810: a plan page froze the browser while someone read it. plans.webGet
// answers again whenever a session linked to the plan moves (each message bumps
// its message_count and updated_at), and every answer rebuilt the whole panel:
// the long charter doc re-parsed its markdown and every task row re-rendered,
// for a change that only one session card draws. This mounts the real panel on
// a plan of the reported size and delivers one such answer through the same
// feed the page's subscription uses.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const flush = async (ms = 20) => { await act(async () => { await tick(ms); }); };

function fakeConvex() {
  const client = offlineConvexClient("https://happy-otter-123.convex.cloud");
  (client as any).sync?.webSocketManager?.terminate?.();
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

const PLAN_ID = "plan_ct104810";
const NOW = Date.now();
const TASKS = Array.from({ length: 32 }, (_, i) => ({
  _id: `task_${i}`,
  _creationTime: NOW - 86_400_000,
  short_id: `ct-${9000 + i}`,
  title: `Task ${i}: make the plan page quiet`,
  status: i % 3 === 0 ? "done" : i % 3 === 1 ? "in_progress" : "open",
  priority: "medium",
  plan_id: PLAN_ID,
  created_at: NOW - 86_400_000,
  updated_at: NOW - 3_600_000,
  activeSession: null,
}));
const DOC = Array.from({ length: 60 }, (_, i) => `## Section ${i}\n\nParagraph ${i} with **bold**, \`code\` and a [link](https://example.com/${i}).\n\n- item a\n- item b\n`).join("\n");
const session = (i: number, message_count: number, updated_at: number) => ({
  _id: `conv_${i}`,
  session_id: `sess_${i}`,
  title: `Worker ${i}`,
  project_path: "/repo",
  message_count,
  is_active: true,
  started_at: NOW - 7_200_000,
  updated_at,
  agent_type: "claude_code",
  active_task_id: i === 0 ? null : `task_${i}`,
});
function webGetAnswer(firstSessionMessages: number, firstSessionUpdatedAt: number) {
  return {
    _id: PLAN_ID,
    _creationTime: NOW - 86_400_000,
    short_id: "pl-900",
    title: "Quiet plan page",
    goal: "Reading a plan never blocks the browser",
    status: "active",
    user_id: "user_plan_test",
    task_ids: TASKS.map((t) => t._id),
    session_ids: ["conv_0", "conv_1", "conv_2"],
    created_at: NOW - 86_400_000,
    updated_at: NOW - 3_600_000,
    workspace: "user:user_plan_test",
    tasks: TASKS,
    sessions: [session(0, firstSessionMessages, firstSessionUpdatedAt), session(1, 40, NOW - 60_000), session(2, 12, NOW - 120_000)],
    doc_content: DOC,
    comments: [],
    author: { name: "Tester", image: null },
  };
}
const planJoins = (d: any) => {
  const { tasks, sessions, doc_content, comments, author } = d;
  return [{ _id: d._id, tasks, sessions, doc_content, comments, author, plan_updated_at: d.updated_at }];
};
const planRow = (d: any) => {
  const { tasks, sessions, doc_content, comments, author, ...row } = d;
  return [row];
};
function deliver(answer: any) {
  applyCollectionFeed("planDetails", answer, planJoins);
  applyCollectionFeed("plans", answer, planRow);
}

function reactFiber(el: Element): any {
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber"));
  return key ? (el as any)[key] : null;
}
// The fiber that drew the charter doc's markdown: its props object is new
// exactly when it rendered again.
function docMarkdownProps(container: Element): any {
  const heading = [...container.querySelectorAll("h2")].find((h) => h.textContent === "Section 0");
  expect(heading).toBeTruthy();
  for (let f = reactFiber(heading!); f; f = f.return) {
    if (f.memoizedProps?.children === DOC) return f.memoizedProps;
  }
  throw new Error("no fiber holds the doc's markdown");
}
// The nearest component above a task's title (its link today): its props
// object is new exactly when the row holding it rendered again.
function taskRowProps(container: Element, title: string): any {
  const label = [...container.querySelectorAll("*")].find((el) => el.childElementCount === 0 && el.textContent === title);
  expect(label).toBeTruthy();
  for (let f = reactFiber(label!); f; f = f.return) {
    if (typeof f.type === "function" || typeof f.type === "object" && f.type) return f.memoizedProps;
  }
  throw new Error(`no component above "${title}"`);
}

test("a session moving on a plan re-renders neither the charter doc nor the task rows", async () => {
  useInboxStore.setState({ currentUser: { _id: "user_plan_test", name: "Tester" } as any, sessions: {}, conversations: {} } as any);
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  deliver(webGetAnswer(5, NOW - 30_000));

  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(
    <ConvexProvider client={fakeConvex()}>
      <MemoryRouter initialEntries={["/plans/pl-900"]}>
        <PlanDetailPanel planId={PLAN_ID} />
      </MemoryRouter>
    </ConvexProvider>,
  ));
  await flush(50);
  expect(container.textContent).toContain("5 msgs");

  const docBefore = docMarkdownProps(container);
  const taskBefore = taskRowProps(container, TASKS[2].title);

  // The answer webGet sends when worker 0 (a general session, tied to no task)
  // writes one more message: only its count and updated_at move.
  await act(() => { deliver(webGetAnswer(6, NOW - 1_000)); });
  await flush(50);

  // The push reaches the screen...
  expect(container.textContent).toContain("6 msgs");
  // ...and costs only what it changed.
  expect({
    docRendered: docMarkdownProps(container) !== docBefore,
    taskRowRendered: taskRowProps(container, TASKS[2].title) !== taskBefore,
  }).toEqual({ docRendered: false, taskRowRendered: false });

  await act(() => root.unmount());
}, { timeout: 30_000 });
