// The overview beside a conversation, mounted for real: one remembered choice
// opens it everywhere, it paints from the store row before the server answers,
// a role's brief takes its place, and a failed summary can be asked for again.
// Only the transport is faked: the feeder's answer and the generate action.
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";
import type { ConversationData } from "./types";
import { mockInboxStore } from "../__tests__/mockInboxStore";

const ID = "k97cxdv2nqef5wfm26jvrxf6fd84a30y";
const story = {
  // A row written before the overview was steps alone still carries this, and nothing draws it.
  now: "Draft saved", through: 20, generated: 1,
  steps: [
    { id: "one", at: 10, human: true, text: "Send the invoice." },
    { id: "two", at: 20, human: true, text: "Draft only." },
  ],
};
type Row = { overview: typeof story | null; due: number | null; writing: boolean; failed: boolean };
let row: Row | undefined;
let answer: Row | null | undefined;
const navigate = mock(() => {});
mockInboxStore(() => ({
  userMessages: {},
  sessionOverviews: row ? { [ID]: { _id: ID, ...row } } : {},
  requestNavigate: navigate,
}));
installModernDom();

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const convex = { ...await import("convex/react") };
const sync = { ...await import("../../hooks/useSyncCollection") };
afterAll(() => {
  mock.module("convex/react", () => convex);
  mock.module("../../hooks/useSyncCollection", () => sync);
});
const generated = mock(async (_args: unknown) => {});
mock.module("convex/react", () => ({ ...convex, useAction: () => generated }));
mock.module("../../hooks/useSyncCollection", () => ({
  ...sync, useSyncCollection: () => ({ ready: answer !== undefined, refused: answer === null, retry: () => {}, data: answer }),
}));
const { ConversationWithOverview } = await import("./ConversationWithOverview");
const { RolePanel } = await import("../../hooks/useOverviewPanel");

const session = {
  _id: ID,
  messages: [
    { role: "user", timestamp: 10, content: "Send invoice", _id: "one" },
    { role: "user", timestamp: 30, content: "Use the new address", _id: "three" },
  ],
} as unknown as ConversationData;
/** `tick` changes to draw the page again over a new store row. */
const Page = ({ enabled = true }: { enabled?: boolean; tick?: number }) => (
  <ConversationWithOverview conversation={session} enabled={enabled}>{(end) => <header>{end}</header>}</ConversationWithOverview>
);

let root: ReturnType<typeof createRoot>;
const render = (el: React.ReactElement) => React.act(async () => root.render(el));
const click = (selector: string) => React.act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  row = { overview: story, due: null, writing: false, failed: false };
  answer = row;
  generated.mockClear();
  navigate.mockClear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => { await React.act(async () => root.unmount()); });

test("remembers the panel, yields to a role brief, shows new direction and jumps to the right message", async () => {
  await render(<Page />);
  await click("[aria-expanded=false]");
  expect(localStorage.getItem("cc.sessionOverview.open")).toBe("1");
  expect(document.querySelectorAll("li")).toHaveLength(3);
  expect(text()).toContain("Use the new address");
  expect(text()).not.toContain("Draft saved");
  await click("li:nth-child(2) button");
  expect(navigate).toHaveBeenCalledWith(ID, { scrollToMessageId: "two", scrollToMessageTimestamp: 20 });
  await click("[aria-expanded=false]");
  await render(<RolePanel.Provider value={() => {}}><Page /></RolePanel.Provider>);
  expect(document.querySelector("aside")).toBeNull();
  await render(<Page />);
  expect(document.querySelector("aside")).toBeTruthy();
  await click("[aria-label='Dismiss overview']");
  expect(localStorage.getItem("cc.sessionOverview.open")).toBe("0");
  expect(generated).not.toHaveBeenCalled();
});

test("the top is the pinned status, and without one the steps begin", async () => {
  await render(<Page />);
  await click("[aria-expanded=false]");
  expect(document.querySelector("aside h3")).toBeNull();
  expect(text()).not.toContain("Draft saved");
  const pinned = { ...session, message_count: 2, thread_state: "Draft waits to be read\nYou: read draft 1042", thread_state_status: "blocked", thread_state_at: Date.now(), thread_state_msg_count: 2 } as unknown as ConversationData;
  await render(<ConversationWithOverview conversation={pinned} enabled>{(end) => <header>{end}</header>}</ConversationWithOverview>);
  expect(document.querySelector("aside h3")?.textContent).toBe("read draft 1042");
  expect(document.querySelectorAll("li")).toHaveLength(3);
  await click("[aria-label='Dismiss overview']");
});

test("paints the stored story before the server answers", async () => {
  answer = undefined;
  await render(<Page />);
  await click("[aria-expanded=false]");
  expect(text()).toContain("Draft only.");
  await click("[aria-label='Dismiss overview']");
});

test("a summary that failed says so, and Try again asks for it", async () => {
  row = answer = { overview: null, due: null, writing: false, failed: true };
  await render(<Page />);
  await click("[aria-expanded=false]");
  expect(text()).toContain("The summary could not be written.");
  await click("[role=status] button");
  expect(generated).toHaveBeenCalledWith({ conversation_id: ID, retry: true });
  await click("[aria-label='Dismiss overview']");
});

test("a call cut off says so until the summary it was writing arrives", async () => {
  const settled = { overview: story, due: null, writing: false, failed: false };
  row = answer = { ...settled, failed: true };
  generated.mockImplementationOnce(async () => { throw new Error("Connection lost while action was in flight"); });
  await render(<Page />);
  await click("[aria-expanded=false]");
  await click("[role=status] button");
  // Back online, the server is still writing it: no failure yet, and nothing to press.
  row = answer = { ...settled, writing: true };
  await render(<Page tick={1} />);
  expect(document.querySelector("[role=status]")).toBeNull();
  expect(text()).toContain("Updating");
  // It never reached the server.
  row = answer = settled;
  await render(<Page tick={2} />);
  expect(text()).toContain("The summary could not be updated.");
  // It did, and here is what it wrote.
  row = answer = { ...settled, overview: { ...story, generated: 2 } };
  await render(<Page tick={3} />);
  expect(document.querySelector("[role=status]")).toBeNull();
  await click("[aria-label='Dismiss overview']");
});

test("a reader who may not open the overview gets no button for it", async () => {
  await render(<Page enabled={false} />);
  expect(document.querySelector("[aria-expanded]")).toBeNull();
});
