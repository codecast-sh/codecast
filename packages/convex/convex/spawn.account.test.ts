// `cast spawn --account <x>` used to succeed when the target machine could not
// launch on <x>: the daemon logged a warning and ran on its own login.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

const TOKEN = "account-spawn-token";
const BOX = "box-1";

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const cc_accounts = {
      active_email: "main@example.com",
      profiles: [
        { name: "main", email: "main@example.com" },
        { name: "work", email: "work@example.com", token: { stored_at: now, expires_at: now + 3_600_000 } },
        { name: "bare", email: "bare@example.com" },
      ],
    };
    await ctx.db.insert("devices", { user_id: user, device_id: BOX, label: "buildbox", platform: "linux", last_seen: now, local_project_roots: ["/repo"], cc_accounts } as any);
  });
  const spawn = (cc_account: string) => t.mutation((api as any).spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: "/repo", git_root: "/repo", device: BOX, prompt: "go", cc_account });
  const written = () => t.run(async (ctx) => (await ctx.db.query("conversations").collect()).length + (await ctx.db.query("daemon_commands").collect()).length);
  const startArgs = () => t.run(async (ctx) => JSON.parse((await ctx.db.query("daemon_commands").collect()).find((c: any) => c.command === "start_session")!.args!));
  return { spawn, written, startArgs };
}

describe("cast spawn --account", () => {
  test.each([
    ["nope", 'no saved account named "nope"'],
    ["work@example.com", 'saved there as "work"'],
    ["bare", "no launch credential"],
  ])("refuses %s and starts nothing", async (account, why) => {
    const { spawn, written } = await setup();
    await expect(spawn(account)).rejects.toThrow(why);
    expect(await written()).toBe(0);
  });

  test.each(["main", "work"])("starts on %s", async (account) => {
    const { spawn, written, startArgs } = await setup();
    await spawn(account);
    expect(await written()).toBeGreaterThan(0);
    // The daemon checks again: the inventory read here can be out of date.
    expect(await startArgs()).toMatchObject({ cc_account: account, cc_account_required: true });
  });
});
