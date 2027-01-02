// What the records machine tests share: the machines, and a session on each.
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

export const TOKEN = "records-machine-token";
export const PATH = "/home/u/app";
export const RECORDS = "records, until further notice";
export const ORIGIN = "https://github.com/acme/app";

/** One person with open and reserved machines, each holding the same checkout, and the calls the tests make as them. */
export async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    for (const [device_id, reserved_for] of [["rec", RECORDS], ["lap", undefined], ["ci", "ci: a pool"], ["line", "build line"], ["box", RECORDS], ["box2", undefined]] as const) {
      await ctx.db.insert("devices", {
        user_id: user, device_id, label: device_id, platform: "linux", last_seen: now, local_project_roots: [PATH],
        ...(reserved_for ? { reserved_for } : {}),
        // A cloud host: wakes on use, so sessions are parked on it.
        ...(device_id === "box" || device_id === "box2" ? { is_remote: true } : {}),
        // A checkout of the repository a run is placed in (lib/runDevicePlace).
        ...(device_id === "rec" || device_id === "lap" ? { cli_version: "1.1.768", git_plane: [{ root: PATH, origin: ORIGIN, origin_ok: true }] } : {}),
      });
    }
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  let n = 0;
  const create = (opts: Record<string, unknown> = {}) => authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: `s-${++n}`, agent_type: "claude_code", project_path: PATH, git_root: PATH, ...opts }],
  });
  const starts = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c) => c.command === "start_session").map((c) => c.target_device_id));
  const runTargets = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c) => c.command === "run_workflow").map((c) => c.target_device_id ?? null));
  const rows = () => t.run((ctx) => ctx.db.query("conversations").collect());
  /** A session that lives on `device`: made on the open machine, then owned there. */
  const livingOn = async (device: string) => {
    const id = await create({ target_device_id: "lap" });
    await t.run((ctx) => ctx.db.patch(id as any, { owner_device_id: device }));
    return id as any;
  };
  /** Reserve `device` for its records now, or open it again. */
  const reserve = (device: string, reserved_for: string | null = RECORDS) => t.run(async (ctx) => {
    const row = (await ctx.db.query("devices").collect()).find((d) => d.device_id === device)!;
    await ctx.db.patch(row._id, { reserved_for: reserved_for ?? undefined });
  });
  return { t, user, authed, create, starts, runTargets, rows, livingOn, reserve };
}
