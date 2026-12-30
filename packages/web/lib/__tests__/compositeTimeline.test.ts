// The transcript builder. ConversationView casts this function's result to its
// own local copy of TimelineItem, so the compiler cannot catch a disagreement
// about the item type string. These tests are what does.
import { describe, expect, it } from "bun:test";
import { buildCompositeTimeline, mergeTimelineMessages, type TimelineItem } from "../compositeTimeline";

const msg = (id: string, timestamp: number) => ({ _id: id, role: "user", content: id, timestamp });
const commit = (id: string, sha: string, timestamp: number) => ({ _id: id, sha, message: id, timestamp });
const event = (id: string, created_at: number, extra: Record<string, unknown> = {}) => ({
  _id: id,
  kind: "push",
  title: id,
  created_at,
  ...extra,
});

const typesOf = (items: TimelineItem[]) => items.map((i) => i.type);

describe("the same words twice within a minute", () => {
  const fyi = '<session-message from="jx7bm3n" intent="inform">\nChecks are green.\n</session-message>';
  const user = (id: string, timestamp: number, content: string) => ({ ...msg(id, timestamp), content });
  const agent = (id: string, timestamp: number, content: string, tool_calls?: any[]) => ({ _id: id, role: "assistant", content, timestamp, tool_calls });
  const ids = (rows: any[]) => buildCompositeTimeline(rows, [], []).map((i) => i.data._id);

  it("is one delivery while the agent has not finished a turn since", () => {
    expect(ids([user("a", 1000, fyi), user("b", 2000, fyi)])).toEqual(["a"]);
    expect(ids([user("a", 1000, fyi), agent("t", 1500, "", [{ id: "1", name: "Bash", input: "{}" }]), user("b", 2000, fyi)])).toEqual(["a", "t"]);
  });

  it("is two messages when a machine sent it again after the agent answered", () => {
    expect(ids([user("a", 1000, fyi), agent("r", 1500, "Noted."), user("b", 2000, fyi)])).toEqual(["a", "r", "b"]);
  });

  it("stays one when a person's own words come back", () => {
    expect(ids([user("a", 1000, "continue"), agent("r", 1500, "On it."), user("b", 2000, "continue")])).toEqual(["a", "r"]);
  });
});

describe("mergeTimelineMessages", () => {
  it("places a persisted interruption before newer replies so the tail keeps the latest activity time", () => {
    const latest = 1_790_000_000_000;
    const interruption = {
      ...msg("old-interrupt", latest - 6 * 24 * 60 * 60 * 1000),
      content: "[Request interrupted by user]",
      _isSettled: true,
    };
    const reply = { ...msg("latest-reply", latest), role: "assistant" };
    const base = buildCompositeTimeline([reply], [], []);
    const items = mergeTimelineMessages(base, [interruption]);
    expect(items.map((item) => item.data._id)).toEqual(["old-interrupt", "latest-reply"]);
    expect(items.at(-1)?.timestamp).toBe(latest);
    expect(items[0].data).toBe(interruption);
    expect(base).toHaveLength(1);
    expect(base[0].data).toBe(reply);
  });

  it("orders local and server pending messages among messages, commits, PRs, and events", () => {
    const base = buildCompositeTimeline(
      [msg("reply", 500)],
      [commit("commit", "sha", 200)],
      [{ _id: "pr", number: 1, title: "PR", state: "open", created_at: 400 }],
      [event("event", 600)],
    );
    const pending = [
      { ...msg("latest-pending", 700), _isOptimistic: true },
      { ...msg("serverpending_1", 300), _serverPendingStatus: "queued" },
      { ...msg("old-interrupt", 100), content: "<turn_aborted>" },
    ];
    const items = mergeTimelineMessages(base, pending);
    expect(items.map((item) => item.data._id)).toEqual([
      "old-interrupt", "commit", "serverpending_1", "pr", "reply", "event", "latest-pending",
    ]);
  });

  it("preserves arrival order for equal timestamps", () => {
    const base = buildCompositeTimeline([msg("reply", 100)], [], []);
    const items = mergeTimelineMessages(base, [msg("interrupt", 100), msg("follow-up", 100)]);
    expect(items.map((item) => item.data._id)).toEqual(["reply", "interrupt", "follow-up"]);
  });

  it("reuses the base when there are no pending messages", () => {
    const base = buildCompositeTimeline([msg("reply", 100)], [], []);
    expect(mergeTimelineMessages(base, [])).toBe(base);
  });
});

describe("buildCompositeTimeline", () => {
  it("names an external event item 'external_event'", () => {
    // ConversationView branches on this exact string in four places: the row
    // key, the height estimate, the render branch and the item id. A rename on
    // one side and not the other paints nothing at all.
    const items = buildCompositeTimeline([msg("m1", 100)], [], [], [event("e1", 200)]);
    expect(typesOf(items)).toEqual(["message", "external_event"]);
  });

  it("sorts events among the messages by time", () => {
    const items = buildCompositeTimeline(
      [msg("m1", 100), msg("m2", 300)],
      [],
      [],
      [event("e1", 200)],
    );
    expect(items.map((i) => i.timestamp)).toEqual([100, 200, 300]);
    expect(typesOf(items)).toEqual(["message", "external_event", "message"]);
  });

  it("drops a commit that also arrived as an event with the same sha", () => {
    const items = buildCompositeTimeline(
      [msg("m1", 100)],
      [commit("c1", "abc123", 150)],
      [],
      [event("e1", 150, { sha: "abc123" })],
    );
    expect(typesOf(items)).toEqual(["message", "external_event"]);
  });

  it("keeps a commit whose sha no event claims", () => {
    const items = buildCompositeTimeline(
      [msg("m1", 100)],
      [commit("c1", "abc123", 150)],
      [],
      [event("e1", 160, { sha: "different" })],
    );
    expect(typesOf(items)).toEqual(["message", "commit", "external_event"]);
  });

  it("keeps a commit that carries no sha at all", () => {
    const items = buildCompositeTimeline(
      [msg("m1", 100)],
      [{ _id: "c1", sha: "", message: "local", timestamp: 150 }],
      [],
      [event("e1", 160, { sha: "abc123" })],
    );
    expect(typesOf(items)).toEqual(["message", "commit", "external_event"]);
  });

  it("returns the cached array when nothing changed, and a new one when events do", () => {
    const messages = [msg("m1", 100)];
    const commits: any[] = [];
    const prs: any[] = [];
    const events = [event("e1", 200)];
    const first = buildCompositeTimeline(messages, commits, prs, events);
    expect(buildCompositeTimeline(messages, commits, prs, events)).toBe(first);
    // A new events array must not be served the cached result: that was the
    // whole reason the cache had to learn about this fourth input.
    const second = buildCompositeTimeline(messages, commits, prs, [...events, event("e2", 300)]);
    expect(second).not.toBe(first);
    expect(second).toHaveLength(3);
  });

  it("holds back git items past an edge of the loaded window while more pages lie beyond it", () => {
    const messages = [msg("m1", 100), msg("m2", 200)];
    const commits = [commit("c0", "a", 50), commit("c1", "b", 150), commit("c2", "c", 250)];
    const prs = [{ _id: "p9", number: 9, title: "late", state: "open", created_at: 300 }];
    const events = [event("e0", 10), event("e9", 400)];
    const ids = (items: TimelineItem[]) => items.map((i) => i.data._id);
    expect(ids(buildCompositeTimeline(messages, commits, prs, events, { hasMoreAbove: true, hasMoreBelow: true })))
      .toEqual(["m1", "c1", "m2"]);
    expect(ids(buildCompositeTimeline(messages, commits, prs, events, { hasMoreBelow: true })))
      .toEqual(["e0", "c0", "m1", "c1", "m2"]);
    expect(ids(buildCompositeTimeline(messages, commits, prs, events)))
      .toEqual(["e0", "c0", "m1", "c1", "m2", "c2", "p9", "e9"]);
  });

  it("still works for callers that pass no events", () => {
    const items = buildCompositeTimeline([msg("m1", 100)], [commit("c1", "abc", 150)], []);
    expect(typesOf(items)).toEqual(["message", "commit"]);
  });
});

it("normalizes a user body once while deduplicating and suppressing blank rows", () => {
  let reads = 0;
  const user = { ...msg("body", 1), get content() { reads++; return "  Prompt  "; } };
  const result = buildCompositeTimeline([user], [], []);
  expect(result).toHaveLength(1);
  expect(result[0].data).toBe(user);
  expect(reads).toBe(1);
});

it("appending a pending prompt does not re-sort the persisted timeline", () => {
  let reads = 0;
  const base: TimelineItem[] = Array.from({ length: 500 }, (_, i) => ({ type: "message", data: msg(String(i), i), get timestamp() { reads++; return i; } }));
  const next = mergeTimelineMessages(base, [msg("pending", 501)]);
  expect(next).toHaveLength(501);
  expect(next[500].data._id).toBe("pending");
  expect(reads).toBe(1);
  expect(next[0]).toBe(base[0]);
});

it("a message-only timeline does not scan timestamps for git-window clipping", () => {
  let reads = 0;
  const message = { ...msg("assistant", 1), role: "assistant", get timestamp() { reads++; return 1; } };
  expect(buildCompositeTimeline([message], [], [], [], { hasMoreAbove: true })).toHaveLength(1);
  expect(reads).toBe(1);
});
