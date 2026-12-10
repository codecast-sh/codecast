// ct-108262: a feeder caught in a backend stall recovers by itself, reports
// the stall once, and the surfaces it feeds keep painting the cached rows.
//
// A stalled backend answers every query with "Function execution timed out
// (maximum duration: 3s)" in the same minute. Convex treats that as terminal:
// nothing re-sends the query until the subscription is dropped. This mounts
// the real org.roles feeder (useSyncOrgTreeFeeder → useSyncCollection →
// useQueryNoThrow → the orgTree slot) next to a role-naming reader
// (useOrgRoles), with only the transport, the auth signal and the error
// reporter faked.
// Run: bun test --isolate hooks/__tests__/useSyncCollection.timeoutRecovery.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

const timeoutError = (n: number) => new Error(`[Request ID: ${n}] Server Error\nFunction execution timed out (maximum duration: 3s)`);
const missingFunction = new Error("[Request ID: e460] Server Error\nCould not find public function for 'org:roles'.");

// A Convex-like transport: each time the query set goes from empty to holding
// the query is a new subscription, and `answerFor(n)` is what the n-th one
// resolves to. A terminal Error sticks until the subscription is dropped.
let subscriptions = 0;
let wasSubscribed = false;
let answerFor: (n: number) => unknown = () => undefined;
const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, unknown>) => {
    const has = Object.keys(queries).length > 0;
    if (has && !wasSubscribed) subscriptions++;
    wasSubscribed = has;
    return has ? { value: answerFor(subscriptions) } : {};
  },
}));

const reported: Error[] = [];
const analytics = { ...(await import("../../lib/analytics")) };
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: (e: Error) => { reported.push(e); } }));

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let useInboxStore: typeof import("../../store/inboxStore").useInboxStore;
let useSyncOrgTreeFeeder: typeof import("../useSyncOrgTree").useSyncOrgTreeFeeder;
let useOrgRoles: typeof import("../useOrgRoles").useOrgRoles;
let ORG_FIXTURE: typeof import("../../components/org/orgFixture").ORG_FIXTURE;
let dom: import("jsdom").JSDOM;
let warn: typeof console.warn;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "localStorage"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ useInboxStore } = await import("../../store/inboxStore"));
  ({ useSyncOrgTreeFeeder } = await import("../useSyncOrgTree"));
  ({ useOrgRoles } = await import("../useOrgRoles"));
  ({ ORG_FIXTURE } = await import("../../components/org/orgFixture"));
  warn = console.warn;
  console.warn = () => {};
}, 60_000);
afterAll(() => {
  console.warn = warn;
  mock.module("convex/react", () => convexReact);
  mock.module("../../lib/analytics", () => analytics);
  closeDomWindow(dom);
});

// What org.roles sends: the fixture's org without session fields, one role renamed.
function rolesOnlyPush(renamed: string): any {
  const strip = (row: any, keys: string[]) => Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));
  return {
    workspace: ORG_FIXTURE.workspace,
    people: ORG_FIXTURE.people.map((p) => strip(p, ["presence", "counts", "sessions", "total"])),
    roles: ORG_FIXTURE.roles.map((r, i) => ({
      ...strip(r, ["counts", "sessions", "total"]),
      ...(i === 0 ? { name: renamed } : {}),
      standing: r.standing ? { conversation_id: r.standing.conversation_id } : null,
    })),
    anchors: ORG_FIXTURE.anchors.map((a) => strip(a, ["short_id", "state", "state_line", "state_status", "state_at"])),
    roles_only: true,
    generated_at: 2,
  };
}

// The role picker's shape: the feeder mounted once, the names read from the store.
function RolePicker() {
  useSyncOrgTreeFeeder();
  const { roles } = useOrgRoles();
  return React.createElement("ul", null, roles.map((r) => React.createElement("li", { key: r._id }, r.name)));
}

let root: import("react-dom/client").Root | null = null;
const names = () => [...document.querySelectorAll("li")].map((li) => li.textContent);
const firstName = () => (useInboxStore.getState() as any).orgTree?.roles[0]?.name;

function mount() {
  jest.useFakeTimers();
  root = createRoot(document.getElementById("root")!);
  React.act(() => root!.render(React.createElement(RolePicker)));
}
// In 1s steps, so effects a re-render schedules get to run.
function run(ms: number) {
  for (let t = 0; t < ms; t += 1_000) React.act(() => jest.advanceTimersByTime(1_000));
}

beforeEach(() => {
  subscriptions = 0;
  wasSubscribed = false;
  reported.length = 0;
  useInboxStore.setState({ orgTree: ORG_FIXTURE, orgTreeServer: ORG_FIXTURE } as any);
});
afterEach(() => {
  React.act(() => root?.unmount());
  root = null;
  jest.useRealTimers();
});

describe("the org.roles feeder through a backend stall", () => {
  test("keeps painting the cached roles, re-subscribes with backoff, reports once, and lands the next answer", () => {
    const cached = ORG_FIXTURE.roles.map((r) => r.name);
    // Two timed-out subscriptions (each with its own request id), then rows.
    answerFor = (n) => (n <= 2 ? timeoutError(n) : rolesOnlyPush("Renamed after the stall"));
    mount();

    run(1_000);
    expect(subscriptions).toBe(1); // no retry inside the first 2s
    expect(names()).toEqual(cached); // the surface still names every role
    expect(reported.length).toBe(1);

    run(2_000);
    expect(subscriptions).toBe(2); // first retry at 2s, still timing out
    expect(names()).toEqual(cached);

    run(27_000);
    expect(subscriptions).toBe(3); // second retry 4s later answers
    expect(firstName()).toBe("Renamed after the stall");
    expect(names()[0]).toBe("Renamed after the stall");
    expect(reported.length).toBe(1); // one stall, one report
  });

  test("an error that is not a timeout is never retried and is reported once", () => {
    answerFor = () => missingFunction;
    mount();
    run(60_000);
    expect(subscriptions).toBe(1);
    expect(reported).toEqual([missingFunction]);
    expect(names()).toEqual(ORG_FIXTURE.roles.map((r) => r.name));
  });
});
