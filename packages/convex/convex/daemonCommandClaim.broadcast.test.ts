import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { api } from "./_generated/api";

setDefaultTimeout(30_000);

// A broadcast (kill_session) is claimed by every machine on the account at the
// same moment. Each device's hold lives in its own daemon_command_claims row, so
// the claims never write the command row they would all conflict on, and one
// machine's claim does not wipe another's hold.
const TOKEN = "broadcast-claim-test-token";

async function seed(command = "kill_session", target_device_id?: string) {
  const t = convexTest(schema, allModules);
  const id = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "me" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    return await ctx.db.insert("daemon_commands", {
      user_id: user, command, args: "{}", created_at: Date.now(), ...(target_device_id ? { target_device_id } : {}),
    } as any);
  });
  const claim = (boot_id: string, device_id: string, release?: boolean) =>
    t.mutation(api.users.claimDaemonCommand, { api_token: TOKEN, command_id: id, boot_id, device_id, ...(release ? { release } : {}) });
  const pending = (boot_id: string, device_id: string) =>
    t.query(api.users.getMyPendingCommands, { api_token: TOKEN, boot_id, device_id });
  const row = () => t.run(async (ctx) => await ctx.db.get(id));
  return { t, id, claim, pending, row };
}

describe("claiming a broadcast command", () => {
  test("every machine gets it and the command row is never written", async () => {
    const { claim, row, t } = await seed();
    const before = await row();
    for (const dev of ["mac", "linux-1", "linux-2"]) expect(await claim(`boot-${dev}`, dev)).toEqual({ claimed: true });
    const after = await row();
    expect(after?.claimed_by).toBeUndefined();
    expect(after?._creationTime).toBe(before!._creationTime);
    const claims = await t.run(async (ctx) => await ctx.db.query("daemon_command_claims").collect());
    expect(claims.map((c) => c.device_id).sort()).toEqual(["linux-1", "linux-2", "mac"]);
  });

  test("a second daemon on the same machine is held, even after other machines claim", async () => {
    const { claim, pending } = await seed();
    expect(await claim("bootA", "mac")).toEqual({ claimed: true });
    expect(await claim("boot-linux", "linux")).toEqual({ claimed: true });
    expect(await claim("bootB", "mac")).toEqual({ claimed: false, reason: "held_by_other" });
    expect(await pending("bootB", "mac")).toHaveLength(0);
    expect(await pending("bootA", "mac")).toHaveLength(1);
    expect(await pending("boot-other", "linux-2")).toHaveLength(1);
  });

  test("the holder releases its own device row only", async () => {
    const { claim } = await seed();
    await claim("bootA", "mac");
    expect(await claim("bootB", "mac", true)).toEqual({ claimed: false, released: false, reason: "not_holder" });
    expect(await claim("bootA", "mac", true)).toEqual({ claimed: false, released: true });
    expect(await claim("bootB", "mac")).toEqual({ claimed: true });
  });

  test("a targeted command keeps its lease on the row", async () => {
    const { claim, row } = await seed("resume_session", "mac");
    expect(await claim("bootA", "mac")).toEqual({ claimed: true });
    expect((await row())?.claimed_by).toBe("bootA");
  });
});
