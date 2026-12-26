// The bell and the notifications page: a busy morning, all of it invented like
// the rest of the world. More unread entries than the bell lists at once, one
// waiting burst that folds into a group (the hourly fold-up sits right above
// the sessions it covers, @codecast/shared/contracts/idleDigest), and read rows
// below. Answered only in fixture mode (../docsShots/answers), so the store
// shots and the docs images keep a quiet bell.
import { summarizeIdleDigest } from "@codecast/shared/contracts";
import { RETRY_SPEC_ID } from "./docs";
import { ASK, cid, DAY, HOUR, MIN, PEOPLE, SESSIONS, type Person } from "./world";

type SessionRef = { _id: string; title: string; agent_type: string };

const actor = (p: Person) => ({ _id: p._id, name: p.name, github_username: p.handle, github_avatar_url: p.image });
const about = (s: SessionRef) => ({
  conversation_id: s._id,
  conversation: { _id: s._id, title: s.title, project_path: "~/src/billing", agent_type: s.agent_type },
});
const from = (p: Person, message: string) => ({ actor: actor(p), message: `${p.name} ${message}` });
const task = (id: string) => ({ entity_type: "task", entity_id: id });
const channel = (id: string) => ({ entity_type: "chat_channel", entity_id: id });

export const NOTIFICATIONS = (now: number) => {
  const { api, e2e, lead, ui, rate, stripe, audit, pg } = SESSIONS;
  const { maya, sarah, jordan, priya } = PEOPLE;
  const waiting = [api, e2e, stripe, rate];
  const unread: Record<string, unknown>[] = [
    { type: "sessions_need_input", message: summarizeIdleDigest(waiting.map((s) => s.title)).message },
    ...waiting.map((s) => ({ type: "session_idle", message: "Finished its turn and waits for your answer", ...about(s) })),
    { type: "chat_mention", ...from(sarah, "mentioned you in #eng: can the retry queue take the overnight events?"), ...channel("hero-ch-eng") },
    { type: "permission_request", message: "Wants to run the ledger migration on staging", ...about(pg) },
    { type: "task_assigned", ...from(maya, "assigned you to ct-4182: Retry queue for failed webhooks"), ...task("hero-t1") },
    { type: "chat_dm", ...from(sarah, "wrote: two tickets came in about dropped Stripe events"), ...channel("hero-dm-sarah") },
    { type: "session_error", message: "Stopped: the 4242 test card is rate limited in CI", ...about(e2e) },
    { type: "task_commented", ...from(maya, "commented on ct-4181: jitter scaling with the delay looks right"), ...task("hero-t13") },
    { type: "conversation_comment", ...from(jordan, "commented: does the backoff cap apply per endpoint?"), ...about(lead) },
    { type: "doc_commented", ...from(priya, "commented on Webhook retry policy: can support replay a dead letter?"), entity_type: "doc", entity_id: RETRY_SPEC_ID },
    { type: "chat_reply", ...from(maya, "replied in a thread in #eng: the dashboard half is next"), ...channel("hero-ch-eng") },
    { type: "agent_notice", message: "The export finished: 31 days of audit log are in the bucket", ...about(audit) },
    { type: "task_status_changed", ...from(sarah, "changed ct-4183 to in progress"), ...task("hero-t2") },
    { type: "comment_reply", ...from(jordan, "replied to your comment: agreed, five attempts is enough"), ...about(rate) },
    { type: "task_completed", message: "ct-4181 is done: Add exponential backoff to webhook retries", ...task("hero-t13") },
    { type: "chat_here", ...from(maya, "posted to everyone here in #incidents: the ledger restarts at 2am"), ...channel("hero-ch-incidents") },
    { type: "session_idle", message: "Pushed the retry button, ready for a look", ...about(ui) },
    { type: "task_unblocked", message: "ct-4184 is ready to start: Dead-letter exhausted deliveries", ...task("hero-t3") },
    { type: "decision_waiting", message: ASK.question, ...about(api) },
    { type: "chat_added", ...from(priya, "added you to #design"), ...channel("hero-ch-design") },
    { type: "task_assigned", ...from(jordan, "assigned you to ct-4175: Upgrade Stripe SDK to v14"), ...task("hero-t10") },
    { type: "mention", ...from(sarah, "mentioned you in a comment"), ...about(stripe) },
    { type: "task_failed", message: "The run for ct-4186 stopped: the events endpoint answered 429", ...task("hero-t5") },
    { type: "chat_post", ...from(jordan, "posted in #billing-alerts: payouts are back to normal"), ...channel("hero-ch-billing") },
    { type: "doc_updated", ...from(maya, "updated Webhook retry policy"), entity_type: "doc", entity_id: RETRY_SPEC_ID },
  ];
  const read: Record<string, unknown>[] = [
    { type: "task_commented", ...from(sarah, "commented on ct-4187: replays are safe now"), ...task("hero-t6") },
    { type: "session_error", message: "Lost its connection, then picked up again", ...about(pg) },
    { type: "chat_mention", ...from(priya, "mentioned you in #design: new icons for the retry states"), ...channel("hero-ch-design") },
    { type: "task_status_changed", ...from(jordan, "changed ct-4179 to in progress"), ...task("hero-t7") },
    { type: "chat_dm", ...from(maya, "wrote: thanks for the quick review"), ...channel("hero-dm-maya") },
  ];
  const row = (n: Record<string, unknown>, i: number, isRead: boolean, created_at: number) => ({
    _id: cid(`notif${isRead ? "read" : "new"}${i}x`),
    read: isRead,
    created_at,
    ...n,
  });
  return [
    // The burst is minutes old, the rest thins out over the day.
    ...unread.map((n, i) => row(n, i, false, now - 4 * MIN - i * (i < 6 ? MIN : 20 * MIN))),
    ...read.map((n, i) => row(n, i, true, now - DAY - i * 3 * HOUR)),
  ];
};
