// Ship again keeps one press in flight: a second press while the session has neither started its run nor answered sends
// nothing more, and each press records the judged files its confirm listed as the person's approval. The web's button
// and the phone's run screen both press through this hook. usePullRequestMerge reads its row with one stable signature,
// so the reader's memo survives a re-render.
// Run: bun test --timeout 60000 hooks/__tests__/useShipAgain.mount.test.tsx
import { afterAll, beforeAll, expect, mock, test } from "bun:test";

// No server here: every subscription stays unanswered.
const convex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convex, useQueries: () => ({}), useQuery: () => undefined, useMutation: () => async () => null }));

const recorded: string[][] = [];
const pressed: Array<string | undefined> = [];
let refusing: string | null = null;
const real = { ...(await import("../usePressApproval")) };
mock.module("../usePressApproval", () => ({
  ...real,
  usePressApproval: (_id: string, active: boolean) => {
    const files = active ? [{ path: "convex/schema.ts", writers: [] }] : null;
    return { files, record: async (change?: string) => (pressed.push(change), recorded.push(files ? files.map((f) => f.path) : []), { recorded: !!files && !refusing, refused: refusing }) };
  },
}));
const sigs: unknown[] = [];
const rowsReal = { ...(await import("../useCollectionRows")) };
mock.module("../useCollectionRows", () => ({
  ...rowsReal,
  useCollectionRows: (key: string, opts: any = {}) => {
    if (key === "pullRequests") sigs.push(opts.sig);
    return rowsReal.useCollectionRows(key, opts);
  },
}));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let useShipAgain: typeof import("../useShipAgain").useShipAgain;
let usePullRequestMerge: typeof import("../useSyncTimeline").usePullRequestMerge;
let useInboxStore: typeof import("../../store/inboxStore").useInboxStore;
let restoreSend: (() => void) | null = null;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "localStorage"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ useShipAgain } = await import("../useShipAgain"));
  ({ usePullRequestMerge } = await import("../useSyncTimeline"));
  ({ useInboxStore } = await import("../../store/inboxStore"));
}, 60_000);
afterAll(() => restoreSend?.());

const FLOW = { slug: "change", label: "Ship" };

test("one press in flight: a second press sends nothing, and the confirm's files are recorded as the approval", async () => {
  const sent: string[] = [];
  const original = useInboxStore.getState().sendMessage;
  useInboxStore.setState({ sendMessage: ((id: string, text: string) => { sent.push(`${id}:${text.slice(0, 30)}`); }) as any });
  restoreSend = () => useInboxStore.setState({ sendMessage: original });
  const seen: { current: ReturnType<typeof useShipAgain> | null } = { current: null };
  let reviewing = false;
  function Probe() {
    seen.current = useShipAgain(FLOW, "conv_subject", reviewing);
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<Probe />));
  expect(seen.current!.sent).toBe(false);

  // A one-click press: sent once, approving nothing; the second press while it is in flight sends nothing.
  await act(async () => { seen.current!.send(); await new Promise((r) => setTimeout(r, 5)); });
  expect(seen.current!.sent).toBe(true);
  await act(async () => { seen.current!.send(); await new Promise((r) => setTimeout(r, 5)); });
  expect(sent).toEqual(["conv_subject:Run your change through the Sh"]);
  expect(recorded).toEqual([[]]);

  // A confirmed press records the files its confirm listed.
  await act(async () => root.unmount());
  reviewing = true;
  const root2 = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root2.render(<Probe />));
  expect(seen.current!.files?.map((f) => f.path)).toEqual(["convex/schema.ts"]);
  await act(async () => { seen.current!.send(); await new Promise((r) => setTimeout(r, 5)); });
  expect(recorded[1]).toEqual(["convex/schema.ts"]);
  expect(sent.length).toBe(2);
  await act(async () => root2.unmount());
});

test("shipping a stopped run again is a press for that run's change; a finished one names none", async () => {
  const seen: { current: ReturnType<typeof useShipAgain> | null } = { current: null };
  const row = (status: string) => ({ _id: "run_1", spawner_conversation_id: "conv_stopped", change_id: "chg_row_1", change_short_id: "chg-1", takes_change: true, status, created_at: 1, updated_at: 1, node_statuses: [] });
  function Probe() {
    seen.current = useShipAgain(FLOW, "conv_stopped", true);
    return null;
  }
  const original = useInboxStore.getState().sendMessage;
  useInboxStore.setState({ sendMessage: (() => {}) as any });
  for (const [status, change] of [["failed", "chg-1"], ["completed", undefined]] as const) {
    pressed.length = 0;
    useInboxStore.setState({ workflowRuns: { run_1: row(status) } } as any);
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<Probe />));
    await act(async () => { seen.current!.send(); await new Promise((r) => setTimeout(r, 5)); });
    expect(pressed).toEqual([change]);
    await act(async () => root.unmount());
  }
  useInboxStore.setState({ sendMessage: original, workflowRuns: {} } as any);
});

test("a refused press asks the session for nothing, says why, and can be pressed again", async () => {
  const sent: string[] = [];
  const original = useInboxStore.getState().sendMessage;
  useInboxStore.setState({ sendMessage: ((_: string, text: string) => { sent.push(text); }) as any });
  const seen: { current: ReturnType<typeof useShipAgain> | null } = { current: null };
  function Probe() {
    seen.current = useShipAgain(FLOW, "conv_refused", true, "chg-2");
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Probe />));
  refusing = "chg-2 was dropped";
  await act(async () => { seen.current!.send(); await new Promise((r) => setTimeout(r, 5)); });
  expect(sent).toEqual([]);
  expect([seen.current!.refusal, seen.current!.sent]).toEqual([{ why: "chg-2 was dropped", change: "chg-2" }, false]);
  refusing = null;
  await act(async () => { seen.current!.send(); await new Promise((r) => setTimeout(r, 5)); });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("`cast flow run change --change chg-2 ");
  expect(seen.current!.refusal).toBeNull();
  await act(async () => root.unmount());
  useInboxStore.setState({ sendMessage: original });
});

test("usePullRequestMerge reads its row with one stable signature across renders", async () => {
  sigs.length = 0;
  let n = 0;
  function Probe() {
    usePullRequestMerge({ repository: "acme/app", number: 7 });
    n++;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Probe />));
  await act(async () => root.render(<Probe />));
  expect(n).toBeGreaterThanOrEqual(2);
  expect(sigs.length).toBeGreaterThanOrEqual(2);
  expect(new Set(sigs).size).toBe(1);
  await act(async () => root.unmount());
});
