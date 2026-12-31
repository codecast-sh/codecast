// #602 round 9. A comment thread's agent that cannot be reached says why, and the reason may name the profile of the session's
// owner (often made from her address). The sweep's own orders never reach this, so it is read here through the real mutation.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld } from "./hideEmail.testkit";

setDefaultTimeout(60_000);

test("her own comment to the agent of her session stores a refusal without her profile, and the prompt that copies it holds none either", async () => {
  const w: any = await hideWorld(true);
  const conversation_id = await w.t.run(async (c: any) => {
    await c.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true } });
    return await c.db.insert("conversations", {
      user_id: w.mia, team_id: w.team, session_id: "refusal-s", short_id: "refusal1", started_at: 1, updated_at: 1, message_count: 0, is_private: false, status: "active",
      agent_type: "claude", claude_profile: "mia.cole", cc_account: "mia.cole@example.dev", workspace: `team:${w.team}`,
    } as any);
  });
  await w.as(w.mia).mutation(api.comments.askAgentInThread, { conversation_id } as any);
  // A teammate asks next: the prompt the agent is given holds the thread so far, the refusal among it.
  await w.as(w.max).mutation(api.comments.askAgentInThread, { conversation_id } as any);
  const stored = await w.t.run(async (c: any) => ({
    comments: (await c.db.query("review_comments").collect()).map((r: any) => r.content),
    pending: (await c.db.query("pending_messages").collect()).map((r: any) => r.content),
  }));
  expect(stored.comments.some((x: string) => x.startsWith("Could not reach the agent"))).toBe(true);
  expect(stored.pending.some((x: string) => x.includes("Could not reach the agent"))).toBe(true);
  expect(JSON.stringify(stored)).not.toMatch(/mia\.cole/i);
});
