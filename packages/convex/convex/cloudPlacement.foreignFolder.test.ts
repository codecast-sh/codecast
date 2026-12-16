// A `cast spawn --device <cloud host>` from another remote machine's folder (Dec 15): run from intern-box-m4pro in
// /Users/codecast/src/union-mobile, aimed at union-line-1. The line host cannot open a /Users path, so the start
// parked for a laptop to prepare the host, and the cloud_spawn went to Ashot's MacBook, which has no such folder and
// failed with "not on this machine"; the row sat parked until it was killed. No laptop serves that folder, so the start
// is left alone: the line host's daemon maps a foreign folder onto its own checkout. A folder a laptop serves (by a root
// or by its home) still parks, prepared by that laptop.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

const TOKEN = "foreign-folder-spawn-token";
const LAPTOP = "76e7d3d6-macbook-pro-182";
const OTHER_LAPTOP = "3d5c7f9b-macbook-pro-2";
const INTERN_BOX = "0c621d6e-intern-box-m4pro";
const LINE_1 = "7f94270a-union-line-1";

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Ashot" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const managed = { managed_by: LAPTOP, state: "running", at: now };
    const devices = [
      { device_id: LAPTOP, label: "macOS - MacBook-Pro-182", platform: "darwin", is_remote: false, last_seen: now, local_project_roots: ["/Users/ashot/src/codecast", "/Users/ashot/src/union-mobile"] },
      { device_id: OTHER_LAPTOP, label: "macOS - MacBook-Pro-2", platform: "darwin", is_remote: false, last_seen: now - 6 * 60 * 60_000, local_project_roots: ["/Users/ashot/src/codecast"] },
      { device_id: INTERN_BOX, label: "macOS - intern-box-m4pro", platform: "darwin", is_remote: true, last_seen: now, cloud_host: managed, local_project_roots: ["/Users/codecast/src/union-mobile"] },
      { device_id: LINE_1, label: "Linux - union-line-1", platform: "linux", is_remote: true, last_seen: now, cloud_host: managed, local_project_roots: ["/home/ubuntu/src/union-mobile"] },
    ];
    for (const d of devices) await ctx.db.insert("devices", { user_id: user, ...d } as any);
  });
  // POST /cli/spawn runs this mutation with the body as sent.
  const spawn = (path: string) => t.mutation((api as any).spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: path, git_root: path, device: LINE_1, prompt: "go" });
  const commands = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).map((c) => ({ command: c.command, device: c.target_device_id, args: JSON.parse(c.args ?? "{}") })));
  const rows = () => t.run((ctx) => ctx.db.query("conversations").collect());
  return { spawn, commands, rows };
}

describe("cast spawn --device <cloud host> from a folder no laptop has", () => {
  test("starts on the line host: a start_session there, no cloud_spawn, nothing parked", async () => {
    const { spawn, commands, rows } = await setup();
    await spawn("/Users/codecast/src/union-mobile");
    const cmds = await commands();
    expect(cmds.filter((c) => c.command === "cloud_spawn")).toEqual([]);
    expect(cmds.filter((c) => c.command === "start_session").map((c) => c.device)).toEqual([LINE_1]);
    const [row] = await rows();
    expect(row.cloud_placement).toBeUndefined();
    expect(row.owner_device_id).toBe(LINE_1);
  });

  test("a laptop's folder still parks, prepared by the laptop: under its roots, or a repo it serves by its home", async () => {
    for (const path of ["/Users/ashot/src/union-mobile", "/Users/ashot/src/brand-new-repo"]) {
      const { spawn, commands, rows } = await setup();
      await spawn(path);
      const cmds = await commands();
      expect(cmds.filter((c) => c.command === "start_session")).toEqual([]);
      expect(cmds.filter((c) => c.command === "cloud_spawn").map((c) => [c.device, c.args.cloud_device_id])).toEqual([[LAPTOP, LINE_1]]);
      expect((await rows())[0]).toMatchObject({ cloud_placement: "pending", owner_device_id: LINE_1 });
    }
  });
});
