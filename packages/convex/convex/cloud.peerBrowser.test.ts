import { describe, expect, test } from "bun:test";
import { commandOutcome, requestPeerBrowserExec, requestPeerBrowserLink } from "./cloud";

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
        return { first: async () => null, collect: async () => [] };
      },
    }),
    get: async (id: string) => commandsById.get(id) ?? null,
    insert: async (_table: string, doc: any) => {
      const id = `cmd_${inserted.length + 1}`;
      inserted.push({ id, doc });
      commandsById.set(id, { _id: id, ...doc });
      return id;
    },
  };
  return {
    db,
    inserted,
    auth: { getUserIdentity: async () => ({ subject: "user_1|session_1" }) },
  };
}

describe("peer browser mutations (requestPeerBrowserLink / requestPeerBrowserExec)", () => {
  test("requestPeerBrowserExec targets the user's online desktop with Chrome connected, skipping team_host", async () => {
    const now = Date.now();
    const devices = [
      {
        device_id: "aws-team-cam",
        user_id: "user_1",
        label: "Union AWS 128GB",
        platform: "linux",
        last_seen: now - 1_000,
        team_host: { key: "k1", linux_user: "cam" },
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
    const ctx = makeCtx(devices);
    const res = await (requestPeerBrowserExec as any)._handler(ctx, {
      device_id: "aws-team-cam",
      argv: ["open", "https://www.upwork.com/nx/wm/client/contracts/45099643"],
      session_key: "sess-1",
    });
    expect(res).toMatchObject({ ok: true, device_id: "7f1f14f4", label: "Camerons-Mac-mini" });
    expect(ctx.inserted).toHaveLength(1);
    expect(ctx.inserted[0].doc.command).toBe("peer_browser_exec");
    expect(ctx.inserted[0].doc.target_device_id).toBe("7f1f14f4");

    // commandOutcome exposes peer_browser_exec rows to the same user
    const outcome = await (commandOutcome as any)._handler(ctx, { command_id: res.command_id });
    expect(outcome).toMatchObject({ target_device_id: "7f1f14f4", executed_at: null });
  });

  test("requestPeerBrowserLink reports relay_available when desktop is not on the same Tailscale user", async () => {
    const now = Date.now();
    const devices = [
      {
        device_id: "aws-team-cam",
        user_id: "user_1",
        label: "Union AWS 128GB",
        platform: "linux",
        last_seen: now - 1_000,
        team_host: { key: "k1", linux_user: "cam" },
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

  test("requestPeerBrowserLink enqueues peer_browser_link when both machines share a Tailscale user", async () => {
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

  test("requestPeerBrowserExec rejects forbidden flags before touching devices", async () => {
    const ctx = makeCtx([]);
    await expect(
      (requestPeerBrowserExec as any)._handler(ctx, {
        device_id: "aws-team-cam",
        argv: ["shot", "-o", "/etc/passwd"],
      }),
    ).rejects.toThrow("not allowed");
  });
});
