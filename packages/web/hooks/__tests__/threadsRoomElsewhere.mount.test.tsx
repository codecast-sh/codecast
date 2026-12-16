// A chat thread from a team that is not on screen still says which room it
// is in: the rail holds only the active team's rooms, so the card reads the
// room the server named on its entry (threads.ts chatKind.facts).
// Run: bun test hooks/__tests__/threadsRoomElsewhere.mount.test.tsx
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { threadRowId, type ThreadInboxRow } from "../../store/threadTypes";
import { dmKeyFor } from "@codecast/shared/chat";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let act: typeof import("react").act;
let hooks: typeof import("../useThreadsSync");
let useInboxStore: typeof import("../../store/inboxStore").useInboxStore;
let dom: import("jsdom").JSDOM;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "localStorage"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ({ act } = await import("react"));
  ({ createRoot } = await import("react-dom/client"));
  hooks = await import("../useThreadsSync");
  ({ useInboxStore } = await import("../../store/inboxStore"));
}, 60_000);
afterAll(() => closeDomWindow(dom));

const VIEWER = "u_viewer";
const OTHER = "k_other";

function chatRow(root: string, channel: string, room: ThreadInboxRow["room"]): ThreadInboxRow {
  return {
    _id: threadRowId("chat", root), kind: "chat", root_key: root, channel_id: channel, team_id: OTHER,
    room, last_activity_at: 100, last_read_at: 50, updated_at: 100, unread: 1,
  };
}

beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: VIEWER, name: "Viewer" },
    clientState: { ui: { active_team_id: "k_active" } },
    pending: {},
    chatRail: [],
    chatChannels: {},
    threadInbox: {
      [threadRowId("chat", "r1")]: chatRow("r1", "ch_dm", { name: "", kind: "dm", team_id: OTHER, dm_key: dmKeyFor(OTHER, [VIEWER, "u_ada"]) }),
      [threadRowId("chat", "r2")]: chatRow("r2", "ch_ops", { name: "ops", kind: "private", team_id: OTHER }),
    },
  } as any);
});

let seen: { cards: ReturnType<typeof hooks.useThreadsCards>; chat: ReturnType<typeof hooks.useThreadInboxCards> } | null = null;
function Probe() {
  seen = { cards: hooks.useThreadsCards(), chat: hooks.useThreadInboxCards() };
  return null;
}

test("another team's DM files under DMs, and each card names its room and team", async () => {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(React.createElement(Probe)));
  const chip = (root: string) => seen!.cards.find((c) => c.id === threadRowId("chat", root))?.chip;
  expect(chip("r1")).toBe("dm");
  expect(chip("r2")).toBe("chat");
  const room = (root: string) => seen!.chat.find((c) => c.entry.root_key === root)?.channel;
  expect(room("r1")).toMatchObject({ id: "ch_dm", kind: "dm", teamId: OTHER, dmMemberIds: ["u_ada"] });
  expect(room("r2")).toMatchObject({ id: "ch_ops", name: "ops", kind: "private", isPrivate: true, teamId: OTHER });
  await act(async () => root.unmount());
});
