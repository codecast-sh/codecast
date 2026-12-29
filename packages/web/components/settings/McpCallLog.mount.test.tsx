import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";

// The log is read live when an admin opens it. The stub answers from `answer`, and records the query's arguments.
const { clearProtectedInboxMemory } = await import("../../store/inboxStore");
const real = { ...(await import("../../hooks/useQueryNoThrow")) };
let answer: () => any = () => undefined;
const asked: any[] = [];
mock.module("../../hooks/useQueryNoThrow", () => ({
  ...real,
  useQueryNoThrow: (_query: unknown, args: unknown) => { asked.push(args); return { data: answer(), error: undefined, retry: () => {} }; },
}));

// The clock the log reads: a test moves it the way minutes pass while the panel stays open.
const realClock = { ...(await import("../../hooks/useCoarseNow")) };
const now = Date.now();
const clock = { now };
mock.module("../../hooks/useCoarseNow", () => ({ ...realClock, useCoarseNow: () => clock.now }));

const ROWS = [
  { _id: "c3", tool: "delete_group", person: "Ben", via: "token", session: "jx7ben3", status: "denied", error: "delete_group is off: a person turns it on in the app", ms: 0, bytes: 0, arg_bytes: 12, at: now - 60_000 },
  { _id: "c2", tool: "list_groups", person: "Ana", via: "token", no_session: true, status: "ok", ms: 120, bytes: 2048, arg_bytes: 0, at: now - 120_000 },
  { _id: "c1", tool: "list_groups", person: "Ben", via: "token", status: "limited", error: "Too many calls from this session", repeats: 4, ms: 0, bytes: 0, arg_bytes: 0, at: now - 180_000 },
];
const server = (over: Record<string, unknown> = {}) => ({ _id: "s1", name: "azure", host: "mcp.example.com", has_key: true, can_manage: true, tools_total: 0, tools_enabled: 0, refreshed_at: now, ...over });

async function mount(servers: any[]) {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/", pretendToBeVisual: true });
  const w = dom.window as any;
  const restore = replaceGlobals({
    window: w, document: w.document, navigator: w.navigator, IS_REACT_ACT_ENVIRONMENT: true,
    HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
    DocumentFragment: w.DocumentFragment, KeyboardEvent: w.KeyboardEvent, Event: w.Event, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter, requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { McpServerList } = await import("./McpServerList");
  const root = createRoot(w.document.getElementById("root"));
  const manage = { saveKey: async () => null, remove: async () => null };
  const draw = () => React.act(async () => root.render(<McpServerList servers={servers} toolsByServer={new Map()} toolsReady setTool={() => {}} manage={manage} />));
  await draw();
  const q = (sel: string) => w.document.querySelector(sel) as HTMLElement | null;
  const all = (sel: string) => [...w.document.querySelectorAll(sel)] as HTMLElement[];
  const done = async () => { await React.act(async () => root.unmount()); restore(); };
  return { React, q, all, done, redraw: draw };
}

test("an admin opens a server's log on demand: nothing is read until then, and each call is a row", async () => {
  asked.length = 0;
  answer = () => ({ server: "azure", calls: ROWS });
  const { React, q, all, done } = await mount([server()]);
  try {
    assert.equal(asked.length, 0, "a closed log reads nothing");
    assert.equal(q("[data-mcp-calls-toggle]")!.textContent, "Calls");
    await React.act(async () => q("[data-mcp-calls-toggle]")!.click());
    assert.deepEqual(asked, [{ server_id: "s1" }]);
    const rows = all("[data-mcp-call]");
    assert.deepEqual(rows.map((r) => r.getAttribute("data-mcp-call")), ["denied", "ok", "limited"]);
    assert.match(rows[0].textContent!, /Refused\s*delete_group\s*Ben · jx7ben3/);
    assert.match(rows[0].textContent!, /delete_group is off: a person turns it on in the app/);
    assert.match(rows[1].textContent!, /Done\s*list_groups\s*Ana · no session/);
    assert.doesNotMatch(rows[0].textContent!, /no session/);
    assert.match(rows[1].textContent!, /120 ms · 2 KB/);
    assert.match(rows[2].textContent!, /Held back/);
    assert.match(rows[2].textContent!, /×4/);
    assert.equal(q("[data-mcp-calls-toggle]")!.textContent, "Hide calls");
    await React.act(async () => q("[data-mcp-calls-toggle]")!.click());
    assert.equal(q("[data-mcp-call-list]"), null, "hidden again");
  } finally {
    await done();
  }
});

test("a log with no calls, one still loading, and one the backend refused each say so", async () => {
  for (const [value, text] of [[{ server: "azure", calls: [] }, /No calls yet/], [undefined, /Loading/], [null, /Not available/], [{ error: "Only a team admin reads the call log" }, /Only a team admin reads the call log/]] as const) {
    clearProtectedInboxMemory(); // a person who never opened this log: an answer held from before would paint instead
    answer = () => value;
    const { React, q, done } = await mount([server()]);
    try {
      await React.act(async () => q("[data-mcp-calls-toggle]")!.click());
      assert.match(q("[data-mcp-calls-state]")!.textContent!, text);
    } finally {
      await done();
    }
  }
});

test("a member who does not administer the workspace has no log to open", async () => {
  answer = () => ({ server: "azure", calls: ROWS });
  const { q, done } = await mount([server({ can_manage: false })]);
  try {
    assert.equal(q("[data-mcp-calls]"), null);
  } finally {
    await done();
  }
});

test("the times keep moving while the panel is open", async () => {
  answer = () => ({ server: "azure", calls: ROWS });
  clock.now = now;
  const { React, q, all, redraw, done } = await mount([server()]);
  try {
    await React.act(async () => q("[data-mcp-calls-toggle]")!.click());
    const before = all("[data-mcp-call]")[0].textContent!;
    clock.now = now + 3 * 60 * 60_000;
    await redraw();
    const after = all("[data-mcp-call]")[0].textContent!;
    assert.notEqual(after, before, "the same row reads a later time once the clock has moved");
    assert.match(after, /3h|hour/i);
  } finally {
    clock.now = now;
    await done();
  }
});
