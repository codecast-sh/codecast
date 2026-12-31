import { dom, restoreGlobals } from "../../components/__tests__/fixtures/composeDom";
import { afterAll, expect, test } from "bun:test";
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

test("nothing is asked for while the overview is put away, and it is once it is open again", async () => {
  const B = "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const session = { _id: B, team_id: "on", updated_at: Date.now(), message_count: 4, user_id: "me" };
  const closed = (overview_open: boolean, message_count: number) =>
    useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, overview_open } }, sessions: { [B]: { ...session, message_count } } }) as any);
  const asked: string[][] = [];
  const convex = { query: async () => [], mutation: async (_: unknown, args: { conversation_ids: string[] }) => { asked.push(args.conversation_ids); return null; } } as any;
  closed(false, 4);
  await overviewRound(convex);
  expect(asked).toEqual([]);
  closed(true, 5);
  await overviewRound(convex);
  expect(asked).toEqual([[B]]);
});
