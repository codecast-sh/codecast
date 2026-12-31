import { describe, expect, test } from "bun:test";
import { autoSwitchCheck, continueAllBlocked, requestAccountSwitch, throttleContinueCheck } from "./accountSwitch";
import { hashToken } from "./apiTokens";
import { fixture } from "./accountSwitch.recovery.testkit";
import { queueMoveContinueIfMidTurn } from "./moveContinue";

// A session held to its brief (one_brief, lib/recordsHold.ts keepsToBrief) is never continued by account recovery: Union refuses the
// verdict of a reviewer that got any message after its brief, so one that stops is replaced.

const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };

/** One Mac whose account has room again, a reviewer (held to its brief or not) and an ordinary session, both stopped. */
function world(one_brief: boolean | undefined, kind = "limit") {
  const f = fixture();
  const account = (name: string, percent: number) => ({
    name, email: `${name}@example.com`, token: { expires_at: f.now + 86_400_000 },
    usage: { fetched_at: f.now - 1_000, session: { percent, resets_at: f.now + 3_600_000 } },
  });
  Object.assign(f.device, { label: "Mac", cc_auto_switch: true, cc_accounts: { ...f.device.cc_accounts, fleet_store: true, launch_profile: "current", profiles: [account("current", 5), account("spare", 5)] } });
  const row = (id: string, extra = {}) => f.conversation(id, kind, { cc_account: undefined, ...extra }) as any;
  const reviewer = row("conversations_reviewer", { one_brief });
  const other = row("conversations_other");
  f.tables.conversations.push(reviewer, other);
  const ctx = { db: f.db, auth, scheduler: f.scheduler };
  const call = (fn: any, args: Record<string, unknown> = {}) => fn._handler(ctx, args);
  const auto = (fn: any) => call(fn, { user_id: "users_owner" });
  /** The sessions something was sent to: a message, or a restart by command. */
  const woken = () => [...new Set([
    ...f.tables.pending_messages.map((m) => m.conversation_id),
    ...f.tables.daemon_commands.flatMap((c) => JSON.parse(c.args).conversation_ids ?? []),
  ])].sort();
  const spend = () => { (f.device as any).cc_accounts.profiles[0].usage.session.percent = 100; };
  return { ...f, reviewer, other, ctx, call, auto, woken, spend };
}
const BOTH = ["conversations_other", "conversations_reviewer"];
const OTHER = ["conversations_other"];

describe("account recovery and a session held to its brief", () => {
  test("a limit that ends continues the others and leaves it stopped, its reason on it", async () => {
    const w = world(true);
    await w.auto(autoSwitchCheck);
    await w.auto(throttleContinueCheck);
    expect(w.woken()).toEqual(OTHER);
    expect(w.reviewer).toMatchObject({ pending_api_error: true, pending_api_error_kind: "limit" });
    expect(w.reviewer.session_error).toBeUndefined();
  });
  test("a spent account moves the others and leaves it", async () => {
    const w = world(true);
    w.spend();
    await w.auto(autoSwitchCheck);
    expect(w.woken()).toEqual(OTHER);
    expect(w.reviewer.pending_api_error).toBe(true);
  });
  test("a spent account moves both when neither is held", async () => {
    const w = world(undefined);
    w.spend();
    await w.auto(autoSwitchCheck);
    expect(w.woken()).toEqual(BOTH);
  });
  test("a dropped connection leaves it too", async () => {
    const w = world(true, "connection");
    await w.auto(autoSwitchCheck);
    await w.call(continueAllBlocked);
    expect(w.woken()).toEqual(OTHER);
  });
  test("a continue of every stopped session leaves it out of the count and the send", async () => {
    const w = world(true);
    expect(await w.call(continueAllBlocked, { dry_run: true, include_subagents: true })).toMatchObject({ would_continue: 1 });
    await w.call(continueAllBlocked, { include_subagents: true });
    expect(w.woken()).toEqual(OTHER);
    expect(w.reviewer.pending_api_error).toBe(true);
    const plain = world(undefined);
    await plain.call(continueAllBlocked);
    expect(plain.woken()).toEqual(BOTH);
  });
  test("a switch of the whole fleet leaves it", async () => {
    const w = world(true);
    await w.call(requestAccountSwitch, { email: "spare@example.com" });
    expect(w.woken()).toEqual(OTHER);
    expect(w.reviewer.pending_api_error).toBe(true);
  });
  test("a parked worker inside it does not restart it", async () => {
    const w = world(true);
    Object.assign(w.reviewer, { pending_api_error: undefined, pending_api_error_kind: undefined, pending_api_error_at: undefined });
    w.tables.conversations.push(w.conversation("conversations_task", "limit", { cc_account: undefined, is_subagent: true, runs_in_parent: true, parent_conversation_id: "conversations_reviewer" }));
    w.spend();
    await w.auto(autoSwitchCheck);
    expect(w.woken()).toEqual(OTHER);
  });
  test("a person's press on it alone continues it; cast naming it alone, or a press on several, does not", async () => {
    const press = world(true);
    await press.call(requestAccountSwitch, { conversation_ids: ["conversations_reviewer"], email: "spare@example.com" });
    expect(press.woken()).toEqual(["conversations_reviewer"]);
    const several = world(true);
    await several.call(requestAccountSwitch, { conversation_ids: BOTH, email: "spare@example.com" });
    expect(several.woken()).toEqual(OTHER);
    const cast = world(true);
    cast.tables.users = [{ _id: "users_owner" }];
    cast.tables.api_tokens = [{ _id: "api_tokens_1", user_id: "users_owner", token_hash: await hashToken("t"), created_at: cast.now, last_used_at: cast.now }];
    await cast.call(requestAccountSwitch, { api_token: "t", conversation_ids: ["conversations_reviewer"], email: "spare@example.com" });
    expect(cast.woken()).toEqual([]);
  });
});

describe("a move to another machine in the middle of a turn", () => {
  test("queues the continue for an ordinary session and none for one held to its brief", async () => {
    const w = world(true);
    await queueMoveContinueIfMidTurn(w.ctx, "conversations_reviewer" as any, "users_owner" as any, true);
    expect(w.woken()).toEqual([]);
    await queueMoveContinueIfMidTurn(w.ctx, "conversations_other" as any, "users_owner" as any, true);
    expect(w.woken()).toEqual(OTHER);
  });
});
