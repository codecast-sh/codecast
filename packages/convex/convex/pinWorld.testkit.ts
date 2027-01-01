// A user with one machine and a handful of conversations, under convex-test, for the trigger-pin suites: the
// machine's accounts decide what an account switch or a start can do, and every row is read back through `row`.
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

export const H = 3_600_000;
export const T0 = Date.now();
export const TOKEN = "m".repeat(64);

const win = (percent: number, resetsIn: number) => ({ percent, resets_at: T0 + resetsIn });
export const profile = (name: string, percent: number, resetH = 5) => ({
  name,
  email: `${name}@x.com`,
  usage: { fetched_at: T0 - 1000, session: win(percent, resetH * H), weekly: win(10, 72 * H) },
  token: { stored_at: T0 - H, expires_at: T0 + 300 * 24 * H },
});

export async function pinWorld(convs: Array<Record<string, unknown>>, opts: { profiles?: any[]; mode?: Record<string, unknown>; device?: Record<string, unknown> } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "A" });
    const mate = await ctx.db.insert("users", { name: "B" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    await ctx.db.insert("devices", {
      user_id: user, device_id: "dev", label: "Mac", platform: "darwin", last_seen: Date.now(), run_pins: true,
      ...(opts.mode ?? { cc_auto_switch: true }), ...opts.device,
      cc_accounts: { active_email: "fleet@x.com", active_since: T0 - 24 * H, profiles: opts.profiles ?? [profile("fleet", 10), profile("work", 100), profile("spare", 1)] },
    });
    const out: any[] = [];
    for (const c of convs) {
      out.push(await ctx.db.insert("conversations", {
        user_id: user, agent_type: "claude_code", status: "active", owner_device_id: "dev", started_at: T0 - H, updated_at: T0 - 30_000,
        message_count: 4, model: "claude-opus-5-5", project_path: "/r", ...c,
      }));
    }
    return { user, mate, convs: out };
  });
  return {
    t, ids,
    as: t.withIdentity({ subject: `${ids.user}|s` }),
    asMate: t.withIdentity({ subject: `${ids.mate}|s` }),
    row: (id: any) => t.run((ctx: any) => ctx.db.get(id)),
    cmds: () => t.run((ctx: any) => ctx.db.query("daemon_commands").collect()),
    starts: async () => ((await t.run((ctx: any) => ctx.db.query("daemon_commands").collect())) as any[]).filter((c: any) => c.command === "start_session").map((c: any) => JSON.parse(c.args)),
    dev: () => t.run((ctx: any) => ctx.db.query("devices").first()),
  };
}

/** A parked trigger run: held to `work`, stopped on its limit. */
export const fixedParked = {
  session_id: "run", cc_account: "work", cc_pin_fixed: true, cc_account_auto: false,
  pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 60_000,
};

/** A run's conversation as a limit left it: the banner stands (the trigger takes such a run at its claim). */
export const atLimit = { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 60_000 };

export const taskOf = (user: any, o: Record<string, unknown> = {}) => ({
  user_id: user, short_id: "tr-1", title: "n", prompt: "r", schedule_type: "once", status: "scheduled", run_at: T0 - 1000,
  run_count: 0, retry_count: 0, max_retries: 3, mode: "apply", created_at: 1, agent_type: "claude", max_runtime_ms: 600000, ...o,
});
