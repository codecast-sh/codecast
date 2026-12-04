import { describe, expect, test } from "bun:test";
import { entityRefsInText } from "@codecast/shared/entities";
import { addressedRefs, addressedRefsOf, addressedRefsSig, ADDRESSED_WINDOW_MS } from "../addressedRefs";

const ME = "u".repeat(32);
const AMY = "a".repeat(32);
const CONV = "k".repeat(32);
const NOW = 1_800_000_000_000;

const line = (over: Record<string, unknown>) => ({
  _id: `m${Math.random()}`,
  channel_id: "room",
  user_id: AMY,
  content: "",
  created_at: NOW - 1000,
  ...over,
});

const refsOf = (over: Partial<Parameters<typeof addressedRefs>[0]>) =>
  addressedRefs({ viewerId: ME, teamId: "team", notifications: {}, chatMessages: {}, chatChannels: { dm: { kind: "dm", team_id: "team" }, room: { kind: "public", team_id: "team" }, other: { kind: "dm", team_id: "elsewhere" } }, ...over }, NOW)
    .map((r) => `${r.type}:${r.id}`);

describe("entityRefsInText", () => {
  test("bare ids, mentions and app urls, each once", () => {
    const refs = entityRefsInText(`see jx72nb2 and @[Fix it ct-4102], plus https://codecast.sh/conversation/${CONV}. Again ct-4102`);
    expect(refs).toEqual([
      { type: "session", id: CONV },
      { type: "session", id: "jx72nb2" },
      { type: "task", id: "ct-4102" },
    ]);
  });
});

describe("addressedRefs", () => {
  test("a direct message's references count, a room line's only when it names me", () => {
    const msgs = {
      a: line({ _id: "a", channel_id: "dm", content: "look at ct-1" }),
      b: line({ _id: "b", content: "unrelated pl-2" }),
      c: line({ _id: "c", content: "for you pl-3", mentions: [ME] }),
    };
    expect(refsOf({ chatMessages: msgs }).sort()).toEqual(["plan:pl-3", "task:ct-1"]);
  });

  test("a reply in a thread I started counts; my own lines do not", () => {
    const msgs = {
      root: line({ _id: "root", user_id: ME, content: "question ct-9" }),
      r: line({ _id: "r", thread_root_id: "root", content: "answer in jx7abcd" }),
    };
    expect(refsOf({ chatMessages: msgs })).toEqual(["session:jx7abcd"]);
  });

  test("session mentions and the typing session count", () => {
    const msgs = {
      a: line({ _id: "a", channel_id: "dm", origin_session_id: CONV, mentions: [{ kind: "session", conversation_id: "s".repeat(32), short_id: "jx7ssss" }] }),
    };
    expect(refsOf({ chatMessages: msgs }).sort()).toEqual([`session:${CONV}`, `session:${"s".repeat(32)}`].sort());
  });

  test("notifications: entity, conversation, text and the chat line they point at; unread first whatever its age", () => {
    const msgs = { m: line({ _id: "m", content: "ref doc:" + "d".repeat(32) }) };
    const notifications = {
      n1: { entity_type: "task", entity_id: "ct-5", read: true, created_at: NOW - 10 },
      n2: { entity_type: "chat_channel", entity_id: "room", chat_message_id: "m", read: false, created_at: NOW - 30 * 24 * 3600_000 },
      n3: { entity_type: "conversation", entity_id: CONV, read: true, created_at: NOW - ADDRESSED_WINDOW_MS - 1 },
    };
    expect(refsOf({ chatMessages: msgs, notifications })).toEqual([`doc:${"d".repeat(32)}`, "task:ct-5"]);
  });

  test("only the workspace team's rooms are scanned", () => {
    const msgs = { a: line({ _id: "a", channel_id: "other", content: "ct-1" }) };
    expect(refsOf({ chatMessages: msgs })).toEqual([]);
    expect(refsOf({ chatMessages: msgs, notifications: { n: { entity_type: "chat_channel", entity_id: "other", chat_message_id: "a", read: false, created_at: NOW } } })).toEqual(["task:ct-1"]);
  });

  test("lines older than the window drop out", () => {
    const msgs = { a: line({ _id: "a", channel_id: "dm", content: "ct-1", created_at: NOW - ADDRESSED_WINDOW_MS - 1 }) };
    expect(refsOf({ chatMessages: msgs })).toEqual([]);
  });

  test("memoized per input identity; the signature follows the set", () => {
    const st = { currentUser: { _id: ME }, clientState: { ui: { active_team_id: "team" } }, notifications: {}, chatMessages: { a: line({ _id: "a", channel_id: "dm", content: "ct-1", created_at: Date.now() }) }, chatChannels: { dm: { kind: "dm", team_id: "team" } } };
    const first = addressedRefsOf(st);
    expect(addressedRefsOf({ ...st })).toBe(first);
    const next = addressedRefsOf({ ...st, chatMessages: { ...st.chatMessages, b: line({ _id: "b", channel_id: "dm", content: "ct-2", created_at: Date.now() }) } });
    expect(addressedRefsSig(next)).not.toBe(addressedRefsSig(first));
  });
});
