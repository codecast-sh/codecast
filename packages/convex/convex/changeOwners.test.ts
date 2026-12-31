import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { ownerOfCommit } from "./lib/changeOwners";

for (const pusher of ["member", "outsider", "missing"] as const) {
  test(`commit without a session or run: ${pusher} pusher determines the person notified`, async () => {
    const t = convexTest(schema, allModules);
    await t.run(async (ctx) => {
      const now = Date.now();
      const team = await ctx.db.insert("teams", { name: "Acme", created_at: now });
      const author = await ctx.db.insert("users", { name: "Author", github_username: "author" });
      const pushedBy = await ctx.db.insert("users", { name: "Pusher", github_username: "pusher" });
      await ctx.db.insert("team_memberships", { user_id: author, team_id: team, role: "member", joined_at: now });
      if (pusher === "member") await ctx.db.insert("team_memberships", { user_id: pushedBy, team_id: team, role: "member", joined_at: now });
      const id = await ctx.db.insert("commits", {
        sha: "a".repeat(40), message: "Change", author_name: "Author", author_email: "author@example.test",
        author_login: "author", ...(pusher !== "missing" ? { pushed_by: "pusher" } : {}),
        timestamp: now, main_at: now, files_changed: 1, insertions: 1, deletions: 0,
        repository: "acme/app", team_id: team, branch: "main",
      });
      const commit = await ctx.db.get(id);
      expect(await ownerOfCommit(ctx, commit!, { workspace: `team:${team}`, team_id: team })).toEqual({
        user_id: pusher === "member" ? pushedBy : author,
        session: null,
      });
    });
  });
}
