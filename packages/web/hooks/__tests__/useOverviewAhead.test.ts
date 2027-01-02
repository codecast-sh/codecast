import { dom, restoreGlobals } from "../../components/__tests__/fixtures/composeDom";
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// What a round of reading ahead does to the overviews a window holds. Run: bun test hooks/__tests__/useOverviewAhead.test.ts

const { useInboxStore } = await import("../../store/inboxStore");
const { overviewRound } = await import("../useOverviewAhead");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const A = "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const store = () => useInboxStore.getState() as any;
const held = () => Object.keys(store().sessionNarratives ?? {});

test("an overview whose words were deleted leaves the store when the round no longer finds it, and only then", async () => {
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  const session = { _id: A, team_id: "on", updated_at: Date.now(), message_count: 4, user_id: "me" };
  useInboxStore.setState({ syncRole: "host", currentUser: { _id: "me" }, teams: [{ _id: "on", features: { session_overview: true } }], sessions: { [A]: session } } as any);
  let answer: unknown = [{ conversation_id: A, covers: 4, status: "ready", narrative: { headline: "Written." } }];
  const asked: string[][] = [];
  const convex = { query: async () => answer, mutation: async (_: unknown, args: { conversation_ids: string[] }) => { asked.push(args.conversation_ids); return null; } } as any;
  await overviewRound(convex);
  expect(held()).toEqual([A]);

  // A message is deleted while the panel is closed. A caller not signed in yet is told nothing of it.
  useInboxStore.setState({ sessions: { [A]: { ...session, message_count: 3 } } } as any);
  answer = null;
  await overviewRound(convex);
  expect(held()).toEqual([A]);
  answer = [];
  await overviewRound(convex);
  expect(held()).toEqual([]);
  expect(asked).toEqual([[A]]);
});

test("a session without one is asked for while the panel is closed, once an hour at most", async () => {
  const B = "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const holds = (message_count: number) =>
    useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, overview_open: false } }, sessions: { [B]: { _id: B, team_id: "on", updated_at: Date.now(), message_count, user_id: "me" } } }) as any);
  const asked: string[][] = [];
  const convex = { query: async () => [], mutation: async (_: unknown, args: { conversation_ids: string[] }) => { asked.push(args.conversation_ids); return null; } } as any;
  holds(4);
  await overviewRound(convex);
  holds(5);
  await overviewRound(convex);
  expect(asked).toEqual([[B]]);
  setSystemTime(new Date(Date.now() + 61 * 60_000));
  await overviewRound(convex);
  setSystemTime();
  expect(asked).toEqual([[B], [B]]);
});

test("one whose first write failed is asked for again after an hour, and what comes of it is fetched within minutes", async () => {
  const C = "jx7ccccccccccccccccccccccccccccc";
  useInboxStore.setState({ sessions: { [C]: { _id: C, team_id: "on", updated_at: Date.now(), message_count: 4, user_id: "me" } } } as any);
  const start = Date.now();
  const askedAt: number[] = [];
  let minute = 0;
  const convex = {
    query: async () => (askedAt.length > 1 && minute >= askedAt[1] + 2 ? [{ conversation_id: C, covers: 4, status: "ready", narrative: { headline: "Written." } }] : []),
    mutation: async () => { askedAt.push(minute); return null; },
  } as any;
  for (; minute < 90 && !held().includes(C); minute += 0.75) {
    setSystemTime(new Date(start + minute * 60_000));
    await overviewRound(convex);
  }
  setSystemTime();
  expect(askedAt).toEqual([0, 60]);
  expect(held()).toContain(C);
  expect(minute).toBeLessThan(65);
});
