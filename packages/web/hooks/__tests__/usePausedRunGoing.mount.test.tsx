// A paused trigger whose run is still going reads as going from the store's own copy of its row, at the coarse clock's tick. The
// list holds the row as it was when its wake signature last changed, so a beat moves nothing a list reads and re-renders nobody, and
// a run nobody drives any more stops reading as one when its lease lapses, with no write.
import "fake-indexeddb/auto";
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/triggers", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => { setSystemTime(); closeDomWindow(dom); });

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const { usePausedRunGoing, usePausedRunsGoing } = await import("../usePausedRunGoing");
const { tickCoarseClocks } = await import("../useCoarseNow");
const { useInboxStore } = await import("../../store/inboxStore");

const MIN = 60_000;
const T = Date.UTC(2027, 0, 1, 12, 0, 0);
const at = (ms: number) => setSystemTime(new Date(ms));
const row = (id: string, extra: Record<string, unknown> = {}) => ({ _id: id, status: "paused", lease_holder: "dev-a", lease_expires_at: T + 5 * MIN, ...extra });
const FOUR = [
  row("scheduled", { status: "scheduled", lease_holder: undefined, lease_expires_at: undefined }),
  row("running", { status: "running" }),
  row("paused", { lease_holder: undefined, lease_expires_at: undefined }),
  row("live"),
];

let renders = 0;
let seen: boolean[] = [];
function One({ task }: { task: any }) { renders++; seen.push(usePausedRunGoing(task)); return null; }
let counted = -1;
function Many({ tasks }: { tasks: any[] }) { counted = usePausedRunsGoing(tasks); return null; }

async function mount(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { root, host, rerender: (n: React.ReactElement) => act(async () => root.render(n)), tick: () => act(async () => tickCoarseClocks()), done: () => act(async () => root.unmount()) };
}
const stored = (rows: any[]) => useInboxStore.setState({ agentTasks: Object.fromEntries(rows.map((r) => [r._id, r])) } as any);

test("the four rows: only the paused one with a run going is the mark, and a running one is not counted twice", async () => {
  at(T + MIN);
  stored(FOUR);
  const out: Record<string, boolean> = {};
  for (const r of FOUR) {
    seen = [];
    const m = await mount(React.createElement(One, { task: r }));
    out[r._id] = seen[seen.length - 1]!;
    await m.done();
  }
  expect(out).toEqual({ scheduled: false, running: false, paused: false, live: true });
  const many = await mount(React.createElement(Many, { tasks: FOUR }));
  expect(counted).toBe(1);
  await many.done();
});

test("a beat re-renders nobody, and the mark stays while the beats come on, however stale the list's copy", async () => {
  at(T + MIN);
  const old = row("live"); // the list's copy, as of the pause: its lease lapses at T + 5 min
  stored([old]);
  renders = 0;
  seen = [];
  const m = await mount(React.createElement(One, { task: old }));
  expect(seen.at(-1)).toBe(true);
  const first = renders;
  for (let i = 2; i <= 12; i++) {
    at(T + i * MIN);
    stored([row("live", { lease_expires_at: T + (i + 5) * MIN })]); // the beat lands in the store, not in the list's row
    await m.tick();
  }
  expect(renders).toBe(first); // a beat moves no signature and no answer: no render at all
  expect(seen.at(-1)).toBe(true); // and the old copy's own lease (T + 5 min) is long lapsed
  await m.done();
});

test("a run nobody drives any more stops reading as one when its lease lapses, with no write", async () => {
  at(T + MIN);
  const live = row("live");
  stored([live]);
  seen = [];
  renders = 0;
  const m = await mount(React.createElement(One, { task: live }));
  expect(seen.at(-1)).toBe(true);
  at(T + 4 * MIN);
  await m.tick();
  expect(seen.at(-1)).toBe(true);
  const before = renders;
  at(T + 6 * MIN);
  await m.tick();
  expect(seen.at(-1)).toBe(false);
  expect(renders).toBe(before + 1);
  await m.done();
});

test("the run's end takes the mark at once: the row no longer holds a lease", async () => {
  at(T + MIN);
  const live = row("live");
  stored([live]);
  seen = [];
  const m = await mount(React.createElement(One, { task: live }));
  expect(seen.at(-1)).toBe(true);
  const ended = row("live", { lease_holder: undefined, lease_expires_at: undefined });
  stored([ended]);
  await m.rerender(React.createElement(One, { task: ended }));
  expect(seen.at(-1)).toBe(false);
  await m.done();
});

test("a teammate's trigger, held in the foreign collection: its beats keep the mark, and the lapse takes it", async () => {
  at(T + MIN);
  const theirs = row("theirs");
  const putForeign = (r: any) => useInboxStore.setState({ agentTasks: {}, foreignTriggers: { [r._id]: r } } as any);
  putForeign(theirs);
  seen = [];
  renders = 0;
  const m = await mount(React.createElement(One, { task: theirs }));
  expect(seen.at(-1)).toBe(true);
  for (let i = 2; i <= 12; i++) {
    at(T + i * MIN);
    putForeign(row("theirs", { lease_expires_at: T + (i + 5) * MIN })); // the live query re-ran and brought the beat
    await m.tick();
  }
  expect(seen.at(-1)).toBe(true);
  at(T + 30 * MIN); // no beat since
  await m.tick();
  expect(seen.at(-1)).toBe(false);
  await m.done();
  useInboxStore.setState({ foreignTriggers: {} } as any);
});

test("the wake signature holds whether a paused row has a lease, and a beat changes nothing in it", async () => {
  const { triggerSig } = await import("../useSyncTriggers");
  const live = row("live");
  expect(triggerSig({ ...live, lease_expires_at: T + 99 * MIN })).toBe(triggerSig(live)); // a beat
  expect(triggerSig({ ...live, lease_holder: undefined, lease_expires_at: undefined })).not.toBe(triggerSig(live)); // handed back, nothing else moved
  expect(triggerSig({ ...row("paused", { lease_holder: undefined, lease_expires_at: undefined }), lease_holder: "dev-a", lease_expires_at: T + MIN })).not.toBe(triggerSig(row("paused", { lease_holder: undefined, lease_expires_at: undefined }))); // a lease gained, nothing else moved
});

test("the lease cleared with no other field changed takes the mark away at once, from the list's own wake", async () => {
  const { useCollectionRows } = await import("../useCollectionRows");
  const { triggerSig } = await import("../useSyncTriggers");
  at(T + MIN);
  stored([row("live")]);
  const marks: boolean[] = [];
  function List() {
    const rows = useCollectionRows<any>("agentTasks", { sig: triggerSig });
    return React.createElement(React.Fragment, null, rows.map((r) => React.createElement(Mark, { key: r._id, task: r })));
  }
  function Mark({ task }: { task: any }) { marks.push(usePausedRunGoing(task)); return null; }
  const m = await mount(React.createElement(List));
  expect(marks.at(-1)).toBe(true);
  await act(async () => stored([row("live", { lease_holder: undefined, lease_expires_at: undefined })])); // a hand-back: no tick, nothing else changed
  expect(marks.at(-1)).toBe(false);
  await act(async () => stored([row("live")])); // a row that gains a lease alone shows the mark
  expect(marks.at(-1)).toBe(true);
  await m.done();
});
