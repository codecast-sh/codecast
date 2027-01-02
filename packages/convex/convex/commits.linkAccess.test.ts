// A session's readers read the commits linked to it, so a commit is linked only by someone who already reads it.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";

const SHA = "a".repeat(40);
const SHORT = SHA.slice(0, 9);

async function world() {
  const t = convexTest(schema, allModules);
  const insert = (table: string, row: Record<string, any>) => t.run((ctx) => (ctx.db as any).insert(table, row)) as Promise<any>;
  const person = async (name: string) => {
    const token = name.repeat(16).slice(0, 48);
    const user = await insert("users", { name, email: `${name}@home.test` });
    const team = await insert("teams", { name: `${name} team`, created_at: 1, invite_code: name });
    await insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
    await insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: Date.now() });
    const session = await insert("conversations", { user_id: user, agent_type: "claude_code", session_id: name, started_at: 1, updated_at: 1, message_count: 0, is_private: true, status: "active" });
    return { user, team, session, token };
  };
  type Who = Awaited<ReturnType<typeof person>>;
  const commitOf = (who: Who) => insert("commits", { sha: SHA, repository: "acme/app", team_id: who.team, message: "Round totals once", author_name: "Vic", author_email: "vic@acme.test", timestamp: 5, files_changed: 1, insertions: 1, deletions: 0 });
  const sessionOf = async (id: any) => ((await t.run((ctx) => ctx.db.get(id))) as any).conversation_id;
  const link = (who: Who) => t.withIdentity({ subject: `${who.user}|session` } as any).mutation(api.commits.linkCommitToSession, { commit_sha: SHA, conversation_id: who.session });
  /** The session's transcript prints the commit's short sha, as git does after a commit. */
  const print = async (who: Who) => {
    const send = (message: Record<string, any>) => t.mutation(api.messages.addMessages, { conversation_id: who.session, api_token: who.token, messages: [message] } as any);
    await send({ role: "assistant", content: "", message_uuid: "m1", timestamp: 10, tool_calls: [{ id: "c1", name: "Bash", input: JSON.stringify({ command: `git commit -m "Round totals once"` }) }] });
    await send({ role: "user", content: "", message_uuid: "m2", timestamp: 11, tool_results: [{ tool_use_id: "c1", content: `[main ${SHORT}] Round totals once\n 1 file changed` }] });
  };
  return { vic: await person("vic"), other: await person("other"), commitOf, sessionOf, link, print };
}

describe("a commit is linked to a session only by someone who reads it", () => {
  test("by hand: one out of reach answers like one that is not there", async () => {
    const w = await world();
    const id = await w.commitOf(w.vic);
    await expect(w.link(w.other)).rejects.toThrow(/not found/);
    expect(await w.sessionOf(id)).toBeUndefined();
    expect(await w.link(w.vic)).toBe(id);
    expect(await w.sessionOf(id)).toBe(w.vic.session);
  });

  test("by hand: another team's row of the same commit does not stand in the way", async () => {
    const w = await world();
    const theirs = await w.commitOf(w.other);
    const mine = await w.commitOf(w.vic);
    expect(await w.link(w.vic)).toBe(mine);
    expect(await w.sessionOf(theirs)).toBeUndefined();
  });

  test("by a sha the session printed: judged as the session's owner", async () => {
    const w = await world();
    const id = await w.commitOf(w.vic);
    await w.print(w.other);
    expect(await w.sessionOf(id)).toBeUndefined();
    await w.print(w.vic);
    expect(await w.sessionOf(id)).toBe(w.vic.session);
  });
});
