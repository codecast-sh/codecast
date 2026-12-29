// The beat says whether an OpenCode store on the machine has neither generation's tables. The field is optional on the
// device row: a beat without it (an older CLI) changes nothing, a false clears it, and a quiet healthy beat writes nothing.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const TOKEN = "opencode-store-token";

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    return user;
  });
  const beat = (extra: Record<string, unknown> = {}) =>
    t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, device_id: "laptop", device_label: "laptop", ...extra }),
    }).then((r: Response) => r.json());
  const row = () => t.run(async (ctx) => (await ctx.db.query("devices").first())!);
  const roster = async () => (await t.withIdentity({ subject: `${user}|session` }).query(api.devices.listDevices, {})).find((d: any) => d.device_id === "laptop");
  return { t, beat, row, roster };
}

describe("opencode_store_unreadable on the heartbeat", () => {
  test("true reaches the device row and the roster, and false clears it", async () => {
    const { beat, row, roster } = await setup();
    await beat({ opencode_store_unreadable: true });
    expect((await row()).opencode_store_unreadable).toBe(true);
    expect((await roster())?.opencode_store_unreadable).toBe(true);
    await beat({ opencode_store_unreadable: false });
    expect((await row()).opencode_store_unreadable).toBeUndefined();
    expect((await roster())?.opencode_store_unreadable).toBeUndefined();
  });

  test("a beat from an older CLI, without the field, leaves it as it was", async () => {
    const { beat, row } = await setup();
    await beat({ opencode_store_unreadable: true });
    await beat();
    expect((await row()).opencode_store_unreadable).toBe(true);
  });

  test("a healthy beat that carries false writes nothing a beat without it would not", async () => {
    const { beat, row } = await setup();
    await beat();
    const first = await row();
    await beat({ opencode_store_unreadable: false });
    const second = await row();
    expect(second.last_seen).toBe(first.last_seen);
    expect("opencode_store_unreadable" in second).toBe(false);
  });

  test("a value that is not a boolean is ignored, and the beat still lands", async () => {
    const { beat, row } = await setup();
    await beat({ opencode_store_unreadable: "yes" });
    expect((await row()).opencode_store_unreadable).toBeUndefined();
  });
});
