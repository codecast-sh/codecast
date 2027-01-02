// What a repository last said of a machine's pushes stays on the machine's row. The daemon keeps the answer in memory, so
// after each restart (about ten releases a day) it reports the checkout without one until it has asked again, and a
// machine that has not said takes runs: for those minutes the repository's no was forgotten (ct-124000).
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const TOKEN = "push-access-token";
const SSH = "git@github.com:acme/tool.git";
const at = (push_ok?: boolean, over: Record<string, unknown> = {}) => ({ root: "/src/tool", origin: SSH, origin_ok: true, ...(push_ok === undefined ? {} : { push_ok }), ...over });

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
  });
  const beat = async (git_plane?: unknown[]) => {
    await t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: TOKEN, version: "1.0.0", platform: "linux", pid: 1, device_id: "box", device_label: "box", ...(git_plane ? { git_plane } : {}) }),
    });
    return (await t.run(async (ctx) => (await ctx.db.query("devices").first())!)).git_plane?.map((g) => g.push_ok);
  };
  return { beat };
}

describe("push access on the heartbeat", () => {
  test("a beat that does not say keeps the last answer, until the machine says otherwise", async () => {
    const { beat } = await setup();
    expect(await beat([at(false)])).toEqual([false]);
    expect(await beat([at()])).toEqual([false]);
    expect(await beat()).toEqual([false]);
    expect(await beat([at(true)])).toEqual([true]);
    expect(await beat([at()])).toEqual([true]);
  });

  test("the answer is the repository's: another checkout of it, its address spelled another way, keeps it", async () => {
    const { beat } = await setup();
    await beat([at(false)]);
    expect(await beat([at(undefined, { root: "/work/tool", origin: "https://github.com/acme/tool" })])).toEqual([false]);
    expect(await beat([at(undefined, { origin: "github.com/acme/other" })])).toEqual([undefined]);
  });

  test("a machine that has never said stays unsaid", async () => {
    const { beat } = await setup();
    expect(await beat([at()])).toEqual([undefined]);
    expect(await beat([at()])).toEqual([undefined]);
  });
});
