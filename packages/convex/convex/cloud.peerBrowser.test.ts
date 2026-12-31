import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { cancelPeerBrowserExec, commandOutcome, requestPeerBrowserExec, requestPeerBrowserLink } from "./cloud";

function makeCtx(devices: any[], pendingCommands: any[] = []) {
  const inserted: any[] = [];
  const commandsById = new Map<string, any>();
  const db: any = {
    query: (table: string) => ({
      withIndex: (_idx: string, _fn: any) => {
        if (table === "devices") {
          return {
            first: async () => devices.find((d) => d._matchFirst) ?? devices[0] ?? null,
            collect: async () => devices,
          };
        }
        if (table === "daemon_commands") {
          return {
            filter: () => ({ take: async (n: number) => pendingCommands.slice(0, n) }),
          };
        }
        if (table === "team_memberships") {
          return { collect: async () => [{ team_id: "team_1", user_id: "user_1" }] };
        }
        if (table === "team_hosts") {
          return { collect: async () => [{ _id: "th_1", team_id: "team_1" }] };
        }
        if (table === "team_host_members") {
          return {
            collect: async () =>
              devices
                .filter((d) => d._teamMember)
                .map((d) => ({ host_id: "th_1", user_id: "user_1", device_id: d.device_id, status: "ready" })),
          };
        }
        return { first: async () => null, collect: async () => [] };
      },
    }),
    get: async (id: string) => commandsById.get(id) ?? null,
    normalizeId: () => null,
    insert: async (_table: string, doc: any) => {
      const id = `cmd_${inserted.length + 1}`;
      inserted.push({ id, doc });
      commandsById.set(id, { _id: id, ...doc });
      return id;
    },
    patch: async (id: string, patch: any) => {
      const cur = commandsById.get(id);
      if (cur) commandsById.set(id, { ...cur, ...patch });
    },
  };
  return {
    db,
    inserted,
    commandsById,
    auth: { getUserIdentity: async () => ({ subject: "user_1|session_1" }) },
  };
}

describe("peer browser mutations (requestPeerBrowserLink / requestPeerBrowserExec / cancelPeerBrowserExec)", () => {
  test("shared team host is refused by default with needs_approval until opted in on the desktop", async () => {
    const now = Date.now();
    const baseDevices = [
      {
        device_id: "aws-team-cam",
        user_id: "user_1",
        label: "Union AWS 128GB",
        platform: "linux",
        last_seen: now - 1_000,
        _teamMember: true,
        _matchFirst: true,
      },
      {
        device_id: "7f1f14f4",
        user_id: "user_1",
        label: "Camerons-Mac-mini",
        platform: "darwin",
        last_seen: now - 5_000,
        browser_bridge_ready: true,
      },
    ];
    const deniedCtx = makeCtx(baseDevices);
    const denied = await (requestPeerBrowserExec as any)._handler(deniedCtx, {
      device_id: "aws-team-cam",
      argv: ["open", "https://www.upwork.com/nx/wm/client/contracts/45099643"],
    });
    expect(denied).toMatchObject({
      ok: false,
      needs_approval: { device_id: "7f1f14f4", label: "Camerons-Mac-mini" },
    });
    expect(deniedCtx.inserted).toHaveLength(0);

    // Once opted in on the desktop, it targets Camerons-Mac-mini and stamps expires_at
    const allowedDevices = [
      baseDevices[0],
      { ...baseDevices[1], peer_browser_allowed_devices: ["aws-team-cam"] },
    ];
    const ctx = makeCtx(allowedDevices);
    const res = await (requestPeerBrowserExec as any)._handler(ctx, {
      device_id: "aws-team-cam",
      argv: ["open", "https://www.upwork.com/nx/wm/client/contracts/45099643"],
      session_key: "sess-1",
    });
    expect(res).toMatchObject({ ok: true, device_id: "7f1f14f4", label: "Camerons-Mac-mini" });
    expect(ctx.inserted).toHaveLength(1);
    expect(ctx.inserted[0].doc.command).toBe("peer_browser_exec");
    expect(ctx.inserted[0].doc.target_device_id).toBe("7f1f14f4");
    const parsedArgs = JSON.parse(ctx.inserted[0].doc.args);
    expect(parsedArgs.requester_shared).toBe(true);
    expect(typeof parsedArgs.expires_at).toBe("number");

    const outcome = await (commandOutcome as any)._handler(ctx, { command_id: res.command_id });
    expect(outcome).toMatchObject({ target_device_id: "7f1f14f4", executed_at: null });

    // Cancel on timeout closes the row so it cannot run late
    const cancelled = await (cancelPeerBrowserExec as any)._handler(ctx, { command_id: res.command_id });
    expect(cancelled).toMatchObject({ cancelled: true, already_claimed: false });
    expect(ctx.commandsById.get(res.command_id).error).toBe("cancelled_by_requester");
  });

  test("requestPeerBrowserLink reports relay_available when opted-in desktop is not on the same Tailscale user", async () => {
    const now = Date.now();
    const devices = [
      {
        device_id: "aws-team-cam",
        user_id: "user_1",
        label: "Union AWS 128GB",
        platform: "linux",
        last_seen: now - 1_000,
        _teamMember: true,
        tailnet: { ip: "100.64.0.9", name: "aws.ts.net", ts_user_id: "u-admin", bindable: true },
        _matchFirst: true,
      },
      {
        device_id: "7f1f14f4",
        user_id: "user_1",
        label: "Camerons-Mac-mini",
        platform: "darwin",
        last_seen: now - 5_000,
        browser_bridge_ready: true,
        peer_browser_allowed_devices: ["aws-team-cam"],
        tailnet: { ip: "100.64.0.2", name: "mac.ts.net", ts_user_id: "u-cam", bindable: true },
      },
    ];
    const ctx = makeCtx(devices);
    const res = await (requestPeerBrowserLink as any)._handler(ctx, {
      device_id: "aws-team-cam",
      token_hash: "a".repeat(64),
      tailnet: { ip: "100.64.0.9", name: "aws.ts.net" },
    });
    expect(res).toMatchObject({ ok: false, relay_available: true, device_id: "7f1f14f4" });
    expect(ctx.inserted).toHaveLength(0);
  });

  test("requestPeerBrowserLink enqueues peer_browser_link automatically for a single-owner cloud host on the same Tailscale user", async () => {
    const now = Date.now();
    const devices = [
      {
        device_id: "aws-ashot",
        user_id: "user_1",
        label: "Cloud Linux",
        platform: "linux",
        is_remote: true,
        last_seen: now - 1_000,
        tailnet: { ip: "100.64.0.9", name: "aws.ts.net", ts_user_id: "u-ashot", bindable: true },
        _matchFirst: true,
      },
      {
        device_id: "76e7d3d6",
        user_id: "user_1",
        label: "Ashot Main Mac",
        platform: "darwin",
        last_seen: now - 3_000,
        browser_bridge_ready: true,
        tailnet: { ip: "100.64.0.2", name: "mac.ts.net", ts_user_id: "u-ashot", bindable: true },
      },
    ];
    const ctx = makeCtx(devices);
    const res = await (requestPeerBrowserLink as any)._handler(ctx, {
      device_id: "aws-ashot",
      token_hash: "b".repeat(64),
      tailnet: { ip: "100.64.0.9", name: "aws.ts.net" },
    });
    expect(res).toMatchObject({ ok: true, device_id: "76e7d3d6", label: "Ashot Main Mac" });
    expect(ctx.inserted[0].doc.command).toBe("peer_browser_link");
    const outcome = await (commandOutcome as any)._handler(ctx, { command_id: res.command_id });
    expect(outcome).toMatchObject({ target_device_id: "76e7d3d6" });
  });

  test("requestPeerBrowserExec rejects bypasses (--out, positional shot, eval --file, do upload) before touching devices", async () => {
    const ctx = makeCtx([]);
    for (const argv of [
      ["shot", "--out", "/tmp/evil.png"],
      ["shot", "/tmp/evil.png"],
      ["shot", "-o/tmp/evil.png"],
      ["eval", "--file", "/etc/passwd"],
      ["do", "upload #e1 /etc/passwd"],
      ["do", "-"],
      ["do", "snapshot --session other"],
      ["fill", "#e1", "--stdin"],
    ]) {
      await expect(
        (requestPeerBrowserExec as any)._handler(ctx, {
          device_id: "aws-team-cam",
          argv,
        }),
      ).rejects.toThrow();
    }
  });
});

describe("peer browser end-to-end via /cli/heartbeat and device-bound tokens", () => {
  test("POST /cli/heartbeat persists browser_bridge_ready, peer_browser_off, and peer_browser_allowed_devices and drives requestPeerBrowserExec", async () => {
    const t = convexTest(schema, allModules);
    const macToken = "mac-heartbeat-token";
    const sharedToken = "shared-host-token";
    await t.run(async (ctx) => {
      const now = Date.now();
      const user = await ctx.db.insert("users", { name: "Cam" });
      const team = await ctx.db.insert("teams", {
        name: "Union",
        slug: "union",
        owner_id: user,
        created_at: now,
      } as any);
      await ctx.db.insert("team_memberships", { team_id: team, user_id: user, role: "member", joined_at: now } as any);
      const th = await ctx.db.insert("team_hosts", {
        team_id: team,
        key: "union-aws",
        label: "Union AWS 128GB",
        host: "union-aws",
        admin_user_id: user,
        created_at: now,
      } as any);
      await ctx.db.insert("team_host_members", {
        host_id: th,
        team_id: team,
        user_id: user,
        linux_user: "cam",
        device_id: "aws-team-cam",
        status: "ready",
        created_at: now,
      } as any);
      await ctx.db.insert("api_tokens", {
        user_id: user,
        token_hash: await hashToken(macToken),
        device_id: "mac-cam-1",
        name: "mac",
        created_at: now,
        last_used_at: now,
      });
      await ctx.db.insert("api_tokens", {
        user_id: user,
        token_hash: await hashToken(sharedToken),
        device_id: "aws-team-cam",
        name: "shared",
        created_at: now,
        last_used_at: now,
      });
    });

    // Shared host heartbeats
    const sharedBeat = await t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: `${sharedToken}.aws-team-cam`,
        version: "1.1.680",
        platform: "linux",
        pid: 100,
        device_id: "aws-team-cam",
        device_label: "Union AWS 128GB",
      }),
    });
    expect(sharedBeat.status).toBe(200);

    // Mac heartbeats with browser_bridge_ready + opt-in for aws-team-cam
    const macBeat = await t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: `${macToken}.mac-cam-1`,
        version: "1.1.680",
        platform: "darwin",
        pid: 200,
        device_id: "mac-cam-1",
        device_label: "Camerons-Mac-mini",
        browser_bridge_ready: true,
        peer_browser_off: false,
        peer_browser_allowed_devices: ["aws-team-cam"],
      }),
    });
    expect(macBeat.status).toBe(200);

    // Confirm the Mac's device row persisted all three fields
    const macRow = await t.run(async (ctx) => {
      const all = await ctx.db.query("devices").collect();
      return all.find((d) => d.device_id === "mac-cam-1");
    });
    expect(macRow?.browser_bridge_ready).toBe(true);
    expect(macRow?.peer_browser_off).toBe(false);
    expect(macRow?.peer_browser_allowed_devices).toEqual(["aws-team-cam"]);

    // Opted-in shared host can now queue peer_browser_exec
    const queued = await t.mutation(api.cloud.requestPeerBrowserExec, {
      api_token: `${sharedToken}.aws-team-cam`,
      device_id: "aws-team-cam",
      argv: ["open", "https://www.upwork.com"],
    });
    expect(queued).toMatchObject({ ok: true, device_id: "mac-cam-1", label: "Camerons-Mac-mini" });

    // Mac posts `peer_browser_off: true` over /cli/heartbeat -> subsequent request is refused
    const macOffBeat = await t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: `${macToken}.mac-cam-1`,
        version: "1.1.680",
        platform: "darwin",
        pid: 200,
        device_id: "mac-cam-1",
        device_label: "Camerons-Mac-mini",
        browser_bridge_ready: true,
        peer_browser_off: true,
        peer_browser_allowed_devices: ["aws-team-cam"],
      }),
    });
    expect(macOffBeat.status).toBe(200);
    const blocked = await t.mutation(api.cloud.requestPeerBrowserExec, {
      api_token: `${sharedToken}.aws-team-cam`,
      device_id: "aws-team-cam",
      argv: ["open", "https://www.upwork.com"],
    });
    expect(blocked).toMatchObject({ ok: false });
  });

  test("a device-bound token on a shared host cannot spoof a single-owner cloud host device_id to bypass opt-in", async () => {
    const t = convexTest(schema, allModules);
    const sharedToken = "shared-bound-token";
    await t.run(async (ctx) => {
      const now = Date.now();
      const user = await ctx.db.insert("users", { name: "Cam" });
      await ctx.db.insert("api_tokens", {
        user_id: user,
        token_hash: await hashToken(sharedToken),
        device_id: "aws-team-cam",
        name: "shared",
        created_at: now,
        last_used_at: now,
      });
      await ctx.db.insert("devices", {
        user_id: user,
        device_id: "aws-team-cam",
        label: "Union AWS 128GB",
        platform: "linux",
        last_seen: now - 1_000,
        status: "online",
      } as any);
      await ctx.db.insert("devices", {
        user_id: user,
        device_id: "aws-solo-1",
        label: "Personal Cloud",
        platform: "linux",
        is_remote: true,
        last_seen: now - 1_000,
        status: "online",
        tailnet: { ip: "100.64.0.9", name: "solo.ts.net", ts_user_id: "u-cam", bindable: true },
      } as any);
      await ctx.db.insert("devices", {
        user_id: user,
        device_id: "mac-cam-1",
        label: "Camerons-Mac-mini",
        platform: "darwin",
        last_seen: now - 1_000,
        status: "online",
        browser_bridge_ready: true,
        tailnet: { ip: "100.64.0.2", name: "mac.ts.net", ts_user_id: "u-cam", bindable: true },
      } as any);
    });

    // Using aws-team-cam's bound token with its own device_id is refused (not opted in)
    const ownRes = await t.mutation(api.cloud.requestPeerBrowserExec, {
      api_token: `${sharedToken}.aws-team-cam`,
      device_id: "aws-team-cam",
      argv: ["open", "https://www.upwork.com"],
    });
    expect(ownRes).toMatchObject({ ok: false, needs_approval: { device_id: "mac-cam-1" } });

    // Spoofing aws-solo-1 with aws-team-cam's bound token is rejected on both exec and link!
    await expect(
      t.mutation(api.cloud.requestPeerBrowserExec, {
        api_token: `${sharedToken}.aws-team-cam`,
        device_id: "aws-solo-1",
        argv: ["open", "https://www.upwork.com"],
      }),
    ).rejects.toThrow(/bound to a different machine/i);

    await expect(
      t.mutation(api.cloud.requestPeerBrowserLink, {
        api_token: `${sharedToken}.aws-team-cam`,
        device_id: "aws-solo-1",
        token_hash: "a".repeat(64),
        tailnet: { ip: "100.64.0.9", name: "solo.ts.net" },
      }),
    ).rejects.toThrow(/bound to a different machine/i);
  });
});
