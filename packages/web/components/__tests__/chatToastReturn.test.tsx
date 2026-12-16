// A CHAT POP-UP OPENED OVER A PAGE LEAVES A WAY BACK TO THAT PAGE (ct-112102).
//
// The person was reading decision sd-6347 when a direct message from a
// teammate arrived as a chat pop-up. They clicked it, chat opened at the
// message, and nothing in chat led back to the decision: getting there took
// three clicks and about fifteen seconds (replay rp-39091 at 31:02).
//
// Mounted where the app mounts it: the dashboard shell entered at the
// decision's address, the arrival delivered through the real toast hook, the
// pop-up's own click, then the chat page. Chat must show one control that
// names where the person came from and, pressed once, returns to that exact
// address. Opening chat directly (a link loaded cold) shows no such control.
// Run: cd packages/web && bun test --isolate components/__tests__/chatToastReturn.test.tsx
import { expect, mock, test } from "bun:test";
import { describeFailures, fixtureId, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

const DECISION_PATH = "/decisions/sd-6347";
const { mountPage } = installDom(`https://app.test${DECISION_PATH}`);
const backend = await installMissingBackend();
await seedViewer();

// The pop-up is a sonner custom toast; keep every real export and capture the
// card the hook asks for, so the test clicks the very card a person sees.
const realSonner = { ...(await import("sonner")) };
type Card = React.ReactElement<{ data: any; onOpen: (d: any) => void }>;
const cards: Array<(id: string) => Card> = [];
const toastFn: any = Object.assign((...a: any[]) => (realSonner.toast as any)(...a), realSonner.toast, {
  custom: (render: (id: string) => Card) => { cards.push(render); return "card"; },
  dismiss: () => {},
});
mock.module("sonner", () => ({ ...realSonner, toast: toastFn }));
mock.module("../../lib/sounds", () => ({ ...(require("../../lib/sounds")), soundChatMessage() {} }));

const { useInboxStore } = await import("../../store/inboxStore");
const { markChatRailLive } = await import("../../lib/chatLive");
const { default: ChatPage } = await import("../../app/chat/page");
const { default: DecisionPage } = await import("../../app/decisions/[id]/page");
const { stampRoster } = await import("../../lib/activeTeam");
const { act } = await import("react");

document.hasFocus = () => true;
const MANUEL = fixtureId("manuel");
const DM = fixtureId("dmmanuel");
const now = Date.now();
const store = useInboxStore.getState();
store.syncTable("teamMembers", stampRoster([
  { _id: VIEWER_ID, name: "Dana Viewer", role: "admin", presence_state: "active" },
  { _id: MANUEL, name: "Manuel", role: "member", presence_state: "active" },
], TEAM_ID) as any);
store.syncTable("chatChannels", [{ _id: DM, team_id: TEAM_ID, workspace: `team:${TEAM_ID}`, name: "", kind: "dm", dm_key: `team:${[MANUEL, VIEWER_ID].sort().join(":")}`, created_at: now - 86_400_000, updated_at: now - 60_000 }] as any);
const before = { _id: fixtureId("before"), user_id: MANUEL, created_at: now - 60_000, preview: "Morning" };
store.syncTable("chatMessages", [{ ...before, team_id: TEAM_ID, channel_id: DM, content: "Morning", updated_at: now - 60_000 }] as any);
const railRow = { channel_id: DM, last_message: before, unread: 0, unread_mentions: 0, notify_level: "all", joined: true, sort_at: now - 60_000 };
useInboxStore.setState({ chatRail: [railRow] } as any);
markChatRailLive();

const where = () => window.location.pathname;
const backControls = (page: { container: HTMLElement }) =>
  [...page.container.querySelectorAll<HTMLElement>(".ch-main a, .ch-main button, .ch-shell a, .ch-shell button")].filter((el) => {
    const label = `${el.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.getAttribute("href") ?? ""}`;
    return /sd-6347|decision/i.test(label);
  });

test("a chat pop-up clicked on a decision opens chat with one control back to that decision", async () => {
  const page = await mountPage(DECISION_PATH, { "decisions/:id": <DecisionPage />, "chat/:channelId": <ChatPage /> });
  try {
    expect(where()).toBe(DECISION_PATH);
    // Manuel's new line: the rail moves, then its row lands and the hook toasts.
    const arrival = { _id: fixtureId("arrival"), user_id: MANUEL, created_at: Date.now(), preview: "Can you look at the release notes?" };
    await act(async () => {
      useInboxStore.getState().syncTable("chatMessages", [{ ...arrival, team_id: TEAM_ID, channel_id: DM, content: arrival.preview, updated_at: Date.now() }] as any);
      useInboxStore.setState({ chatRail: [{ ...railRow, last_message: arrival, unread: 1, sort_at: Date.now() }] } as any);
    });
    await page.waitFor(() => cards.length > 0, 5_000);
    expect(cards.length, "the arrival should pop up a chat card").toBeGreaterThan(0);
    const card = cards[cards.length - 1]("card");
    // The card's own click, exactly as the pop-up wires it.
    await act(async () => card.props.onOpen(card.props.data));
    await page.waitFor(() => !!page.container.querySelector(".ch-shell"), 10_000);
    expect(where()).toBe(`/chat/${DM}`);
    expect(describeFailures(page)).toBe("");

    const back = backControls(page);
    expect(back.map((el) => el.outerHTML.slice(0, 160)), "chat should offer one control naming the decision the person came from").toHaveLength(1);
    await act(async () => back[0].click());
    await page.waitFor(() => where() === DECISION_PATH, 5_000);
    expect(where()).toBe(DECISION_PATH);
  } finally {
    await page.unmount();
  }
}, 120_000);

test("chat opened from a link, not from a pop-up, shows no way back to a decision", async () => {
  window.history.replaceState(null, "", `/chat/${DM}`);
  const page = await mountPage(`/chat/${DM}`, { "decisions/:id": <DecisionPage />, "chat/:channelId": <ChatPage /> });
  try {
    await page.waitFor(() => !!page.container.querySelector(".ch-shell"), 10_000);
    expect(where()).toBe(`/chat/${DM}`);
    expect(backControls(page)).toHaveLength(0);
  } finally {
    await page.unmount();
  }
}, 120_000);
