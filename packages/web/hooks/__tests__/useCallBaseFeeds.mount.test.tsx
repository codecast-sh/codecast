import { afterAll, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { mount } from "../../components/faces/__tests__/faceRowHarness";
import { useInboxStore } from "../../store/inboxStore";
import { roomPresence } from "../../lib/calls/roomPresence";

const realConvex = { ...(await import("convex/react")) };
const realQuery = { ...(await import("../useQueryNoThrow")) };
afterAll(() => {
  mock.module("convex/react", () => realConvex);
  mock.module("../useQueryNoThrow", () => realQuery);
  useInboxStore.getState().setCallFeed({ answered: false, caughtUp: true });
});
const client = {
  connectionState: () => ({ isWebSocketConnected: true, connectionRetries: 0 }),
  subscribeToConnectionState: () => () => {},
};
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => client, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) }));
const refused = new Error("Server Error");
const config = { enabled: true };
let failing = false;
mock.module("../useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: (query: any) => {
    const name = getFunctionName(query);
    if (name.endsWith("getCallConfig")) return { data: config, error: undefined, retry() {} };
    return { data: undefined, error: failing && name.endsWith("getLiveRooms") ? refused : undefined, retry() {} };
  },
}));
const { useCallBaseFeeds } = await import("../useCallBaseFeeds");
function Feeds() {
  useCallBaseFeeds();
  return null;
}

test("a live rooms query the server refuses frees the huddle button, and one still loading does not", async () => {
  useInboxStore.setState({ callOccupancy: {}, liveRooms: [], callFeed: { answered: false, caughtUp: true } } as any);
  await mount(<Feeds />);
  expect(roomPresence(useInboxStore.getState(), "channel:c1")).toBe("unknown");
  failing = true;
  await mount(<Feeds />);
  expect(roomPresence(useInboxStore.getState(), "channel:c1")).toBe("empty");
});
