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
  now: "Draft saved", through: 20,
  steps: [
    { id: "one", at: 10, human: true, text: "Send the invoice." },
    { id: "two", at: 20, human: true, text: "Draft only." },
  ],
};
type Row = { overview: typeof story | null; due: number | null; failed: boolean };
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
const Page = ({ enabled = true }: { enabled?: boolean }) => (
  <ConversationWithOverview conversation={session} enabled={enabled}>{(end) => <header>{end}</header>}</ConversationWithOverview>
);

let root: ReturnType<typeof createRoot>;
const render = (el: React.ReactElement) => React.act(async () => root.render(el));
const click = (selector: string) => React.act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  row = { overview: story, due: null, failed: false };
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

test("paints the stored story before the server answers", async () => {
  answer = undefined;
  await render(<Page />);
  await click("[aria-expanded=false]");
  expect(text()).toContain("Draft only.");
  await click("[aria-label='Dismiss overview']");
});

test("a summary that failed says so, and Try again asks for it", async () => {
  row = answer = { overview: null, due: null, failed: true };
  await render(<Page />);
  await click("[aria-expanded=false]");
  expect(text()).toContain("The summary could not be written.");
  await click("[role=status] button");
  expect(generated).toHaveBeenCalledWith({ conversation_id: ID, retry: true });
  await click("[aria-label='Dismiss overview']");
});

test("a reader who may not open the overview gets no button for it", async () => {
  await render(<Page enabled={false} />);
  expect(document.querySelector("[aria-expanded]")).toBeNull();
});
