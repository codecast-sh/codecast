// #602 round 8. `cast search --member` finds a teammate by their name, or by an address only while the reader may read it: a
// person who hides theirs is not found by it, nor by the part before its @, and what a search answers names no address.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(60_000);

async function seeded(hide: boolean) {
  const w: any = await hideWorld(hide);
  const token = "tok-member-search";
  const now = Date.now();
  await w.t.run(async (c: any) => {
    await c.db.insert("api_tokens", { user_id: w.max, token_hash: await hashToken(token), name: "cli", created_at: now, last_used_at: now } as any);
    const conversation_id = await c.db.insert("conversations", {
      user_id: w.mia, team_id: w.team, is_private: false, agent_type: "claude_code", session_id: "mia-s", title: "quokka work", subtitle: "", idle_summary: "",
      first_prompt: "quokka opening prompt", started_at: now - 1000, updated_at: now, message_count: 1, status: "active",
    } as any);
    await c.db.insert("messages", { conversation_id, message_uuid: "mia-m", role: "user", content: "quokka secret text", timestamp: now } as any);
  });
  const ask = (member_name?: string): Promise<any> => w.t.query(api.conversations.searchForCLI, { api_token: token, query: "quokka", ...(member_name ? { member_name } : {}) });
  return { w, ask };
}

describe("cast search by member name", () => {
  test("a person who hides their address is not found by it, by its part before the @, or by a piece of either", async () => {
    for (const needle of [MIA, "mia.cole", "mia.cole@exa", "ia.cole", "cole@example"]) {
      const { ask } = await seeded(true);
      expect((await ask(needle)).error).toMatch(/No team member found matching/);
    }
  });

  test("the same person is found by them while the address is shown, and the search then answers with her sessions", async () => {
    for (const needle of [MIA, "mia.cole", "ia.cole"]) {
      const { ask } = await seeded(false);
      const found = await ask(needle);
      expect(found.error).toBeUndefined();
      expect(found.conversations.map((r: any) => r.title)).toEqual(["quokka work"]);
    }
  });

  test("a teammate with a name is found by it either way, and what the search answers names no address of a person who hides it", async () => {
    const { w, ask } = await seeded(true);
    await w.t.run((c: any) => c.db.patch(w.mia, { name: "Milo" }));
    const found = await ask("milo");
    expect(found.conversations.map((r: any) => r.title)).toEqual(["quokka work"]);
    expect(JSON.stringify(await ask())).not.toMatch(/mia\.cole/i);
  });
});
