// A REFERENCE TO A SESSION THAT HAS NOT REACHED THE CLIENT YET OPENS IT (ct-111142).
//
// An agent replies "I started session jx792eh on your laptop … It's queued
// and will begin when the laptop has room." The person clicks the reference at
// once. The server already holds that conversation (the spawn created it), but
// this browser's store does not: it arrives only when the session starts and
// syncs, about 90 seconds later in the recording (rp-39053, 21:27-21:31: four
// clicks, nothing opened).
//
// Mounted the way the app mounts it: the inbox inside the dashboard shell,
// showing the conversation that holds the reply, over a Convex transport that
// answers the queries a reference and the inbox ask about that session.
// Clicking the reference must put that session on the stage.
// Run: cd packages/web && bun test --isolate components/__tests__/justStartedSessionRef.mount.test.tsx
import { expect, test } from "bun:test";
import { describeFailures, fixtureId, installDom, installMissingBackend, missingFunctionError, seedCachedSession, seedViewer, VIEWER_ID } from "../../test-helpers/missingBackend";

const CURRENT = fixtureId("convwithreply");
// The just-started session: queued, untitled, no messages yet.
const QUEUED = "jx792eh" + fixtureId("queuedspawn").slice(7);
const SHORT = QUEUED.slice(0, 7);
const now = Date.now();
const QUEUED_ROW = {
  _id: QUEUED,
  short_id: SHORT,
  session_id: "sess-queued-spawn",
  status: "active",
  message_count: 0,
  project_path: "/src/codecast",
  agent_type: "claude_code",
  updated_at: now,
  started_at: now,
  is_active: true,
  is_own: true,
  user_id: VIEWER_ID,
};

const { mountPage } = installDom(`https://app.test/conversation/${CURRENT}`);
// Only the just-started session is answered; every other call is refused, so
// the reply's own conversation opens from the cache as it does in the app.
const isQueued = (ref: unknown) => typeof ref === "string" && (ref === QUEUED || ref === SHORT);
const about = (name: string, of: (args: any) => unknown, answer: unknown) => (args: any) =>
  isQueued(of(args)) ? answer : missingFunctionError(name);
await installMissingBackend({
  answers: {
    // The reference's own lookup, by short id (EntityIdPill → useEntityResolution).
    "conversations:webGet": about("conversations:webGet", (a) => a?.short_id ?? a?.id, QUEUED_ROW),
    // The inbox's lookup for a target it does not hold (useMissingSessionLookup).
    "conversations:getConversation": about("conversations:getConversation", (a) => a?.conversation_id, { ...QUEUED_ROW, messages: [], user: { _id: VIEWER_ID, name: "Dana Viewer" } }),
    // The deep-link resolver, for either form of the id.
    "conversations:resolveConversation": about("conversations:resolveConversation", (a) => a?.id, { conversation_id: QUEUED, access_level: "owner" }),
  },
});
await seedViewer();

const { default: ConversationRoute } = await import("../../app/conversation/[id]/page");
const { default: InboxPage } = await import("../../app/inbox/page");
const { useInboxStore } = await import("../../store/inboxStore");

await seedCachedSession(CURRENT, "Silence laptop notifications", [
  { role: "user", content: "Spawn a session to add a per-device mute and ship it." },
  { role: "assistant", content: `I started session ${SHORT} on your laptop (jb-m5-max) in \`~/code/codecast\`. It's queued and will begin when the laptop has room.` },
]);

const routes = { "conversation/:id": <ConversationRoute />, inbox: <InboxPage /> };

test("clicking a just-started session's reference opens it before the session has synced to the client", async () => {
  const page = await mountPage(`/conversation/${CURRENT}`, routes);
  try {
    await page.waitFor(() => page.text().includes("It's queued and will begin"));
    expect(describeFailures(page)).toBe("");
    expect(page.text()).toContain("It's queued and will begin");
    // The miss's state: the server knows the session, this client does not.
    expect(useInboxStore.getState().sessions[QUEUED]).toBeUndefined();

    const ref = [...page.container.querySelectorAll("a")].find((a) => {
      const href = a.getAttribute("href") ?? "";
      return href.includes(QUEUED) || href.includes(SHORT);
    });
    expect(ref, "the reply names the session as a reference").toBeDefined();

    const React = await import("react");
    await (React as any).act(async () => {
      ref!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await page.waitFor(() => !page.text().includes("It's queued and will begin"), 5_000);

    const s = useInboxStore.getState();
    // What the person sees afterwards: the stage left the reply's conversation
    // for the session the reference names.
    expect({
      current: s.currentSessionId,
      stillShowingReply: page.text().includes("It's queued and will begin"),
    }).toEqual({ current: QUEUED, stillShowingReply: false });
  } finally {
    await page.unmount();
  }
}, 120_000);
