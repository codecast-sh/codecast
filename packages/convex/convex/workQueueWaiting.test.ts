// How a session waiting in the work queue reads to the agents that wait on it
// (`cast sessions <id> --until`, the feed): a queued start has no process, so
// it would lapse to idle, which every wait counts as settled. It reads dormant
// with its place instead, and `start_queued` keeps `--until` waiting.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { api } from "./_generated/api";
import { cliSessionClassifier } from "./cliSessionClassifier";
import type { Id } from "./_generated/dataModel";
import { GB, TOKEN, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

describe("a `cast spawn --subagent` worker waiting in the queue", () => {
  test("reads dormant, queued, with its place past the live window, and stops being queued once the drain starts it", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const lead = await w.conv("lead", { message_count: 3 });
    const res = await w.t.mutation(api.spawn.createSessionFromCli, {
      api_token: TOKEN, prompt: "check it", agent_type: "claude_code", project_path: "/repo", git_root: "/repo", parent_session: String(lead), subagent_caps: {},
    });
    expect(res.start_queue_place).toBe(1);
    const worker = res.conversation_id as Id<"conversations">;
    const read = async () => {
      const out = await w.t.query(api.conversations.inboxForCLI, { api_token: TOKEN, session_ids: [String(worker)] });
      return out.sessions.find((s: any) => String(s.id) === String(worker));
    };

    for (const minutes of [1, 11, 60]) {
      setSystemTime(new Date(w.now + minutes * 60_000));
      const row = await read();
      expect(row).toMatchObject({ work_state: "dormant", start_queued: true, activity: { state: "sleeping", flavor: "queued", words: "Waiting to start · 1st" } });
      const fed = await w.t.run(async (ctx) => cliSessionClassifier(ctx, Date.now()).classify(await ctx.db.get(worker)));
      expect(fed.work_state).toBe("dormant");
      // The team form (`cast sessions --team|-g|-m … --until`) reads the feed.
      const feed: any = await w.t.query(api.conversations.feedForCLI, { api_token: TOKEN, all_teams: true, mine_only: true, limit: 200 });
      expect(feed.conversations.find((c: any) => String(c.id) === String(worker))).toMatchObject({ work_state: "dormant", start_queued: true });
    }

    await w.setMachine("mac", { free: 40 * GB, at: Date.now() - 5_000 });
    await w.drain(Date.now());
    expect(await w.starts()).toEqual([{ conversation: String(worker), device: "mac" }]);
    expect((await read()).start_queued).toBe(false);
  });
});
