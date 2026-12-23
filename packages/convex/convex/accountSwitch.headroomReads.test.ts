import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { requestAccountSwitch } from "./accountSwitch";
import { allModules } from "./testModules.testkit";
import type { CcUsage } from "@codecast/shared/contracts";
import { usageMayBlockAnyModel } from "./lib/modelRoom";

// Anthesis's Dec 21 revive failed twice on unrelated updateSessionId and
// addMessages writes, despite the selected account having room. Exercise the
// real handler and DB, recording the indexes that enter its transaction.
async function setup(usage: (now: number) => CcUsage | undefined, model = "claude-opus-5-5") {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Owner" });
    await ctx.db.insert("devices", {
      user_id: user, device_id: "mac", last_seen: now,
      cc_accounts: {
        active_email: "old@example.com",
        profiles: [
          { name: "old", email: "old@example.com" },
          { name: "target", email: "target@example.com", usage: usage(now) },
        ],
      },
    } as any);
    const conversation = (session: string, parked: boolean) => ctx.db.insert("conversations", {
      user_id: user, session_id: session, agent_type: "claude_code", status: "active",
      owner_device_id: "mac", model, started_at: now - 60_000, updated_at: now - 10_000,
      message_count: 2,
      ...(parked ? { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 10_000 } : {}),
    } as any);
    const parked = await conversation("parked", true);
    const active = await conversation("active", false);
    return { user, parked, active };
  });
  const indexes: string[] = [];
  const request = (args: Record<string, unknown> = {}) => t.withIdentity({ subject: `${ids.user}|test` }).run(async (ctx) => {
    const db = new Proxy(ctx.db, {
      get(target, prop) {
        if (prop === "query") return (table: any) => {
          const query = target.query(table);
          return new Proxy(query, {
            get(q, key) {
              if (key === "withIndex") return (index: any, range: any) => {
                if (table === "conversations") indexes.push(index);
                return q.withIndex(index, range);
              };
              const value = (q as any)[key];
              return typeof value === "function" ? value.bind(q) : value;
            },
          });
        };
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return (requestAccountSwitch as any)._handler({ ...ctx, db }, {
      profile: "target", refuse_spent: true, ...args,
    });
  });
  return { t, ids, indexes, request };
}

const window = (percent: number, now: number) => ({ percent, resets_at: now + 3_600_000 });
const healthy = (now: number): CcUsage => ({ fetched_at: now, weekly: window(19, now) });

describe("switching to an account with headroom", () => {
  test("the shortcut respects exact resets, unknown resets, and spend blocks over credits", () => {
    const now = 1_000;
    expect(usageMayBlockAnyModel({ fetched_at: now, weekly_scoped: { percent: 100, resets_at: now, label: "Fable" } }, now)).toBe(false);
    expect(usageMayBlockAnyModel({ fetched_at: now, weekly_scoped: { percent: 100, label: "fAbLe" } }, now)).toBe(true);
    expect(usageMayBlockAnyModel({ fetched_at: now, scoped: [{ percent: 100, label: "OpUs" }] }, now)).toBe(true);
    expect(usageMayBlockAnyModel({ ...healthy(now), blocked_until: now + 1, extra: { enabled: true, percent: 0 } }, now)).toBe(true);
  });

  for (const [name, usage] of [
    ["all-model room", healthy],
    ["unmeasured account", () => undefined],
    ["room on model-scoped windows", (now: number) => ({ ...healthy(now), weekly_scoped: { ...window(40, now), label: "Fable" }, scoped: [{ ...window(50, now), label: "Opus" }] })],
    ["reset model window", (now: number) => ({ ...healthy(now), weekly_scoped: { percent: 100, resets_at: now - 1, label: "Fable" } })],
    ["available usage credits", (now: number) => ({ ...healthy(now), weekly: window(100, now), extra: { enabled: true, percent: 10 } })],
  ] satisfies [string, (now: number) => CcUsage | undefined][]) {
    test(`${name}: the probe and switch do not read active transcript rows`, async () => {
      const f = await setup(usage);
      const probe = await f.request({ dry_run: true, include_subagents: true });
      expect(probe.conversations).toBe(1);
      const result = await f.request({ include_subagents: true });
      expect(result.devices).toBeGreaterThan(0);
      expect(f.indexes).not.toContain("by_user_updated");
      const commands = await f.t.run((ctx) => ctx.db.query("daemon_commands").collect());
      const revived = commands.flatMap((c) => JSON.parse(c.args ?? "{}").conversation_ids ?? []);
      expect(revived).toContain(f.ids.parked);
      expect(revived).not.toContain(f.ids.active);
    });
  }

  test("a pure swap with headroom also leaves active transcripts out of the read set", async () => {
    const f = await setup(healthy);
    await f.request({ continue_blocked: false });
    expect(f.indexes).not.toContain("by_user_updated");
  });

  for (const field of ["weekly_scoped", "scoped"] as const) {
    for (const model of ["claude-fable-5-2", "claude-opus-5-5"]) {
      test(`${field}: a full Fable window still weighs the fleet (${model})`, async () => {
        const f = await setup((now) => {
          const full = { ...window(100, now), label: "Fable" };
          return { ...healthy(now), [field]: field === "scoped" ? [full] : full };
        }, model);
        if (model.includes("fable")) await expect(f.request({ dry_run: true })).rejects.toThrow("has no room");
        else expect((await f.request({ dry_run: true })).conversations).toBe(1);
        expect(f.indexes).toContain("by_user_updated");
      });
    }
  }

  test("a spend block is not mistaken for room on the weekly meter", async () => {
    const f = await setup((now) => ({ ...healthy(now), blocked_until: now + 3_600_000 }));
    await expect(f.request({ dry_run: true })).rejects.toThrow("spend limit reached");
  });
});
