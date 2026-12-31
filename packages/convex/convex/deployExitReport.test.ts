import { linkReaderFor } from "./lib/access";
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { setup } from "./deployRecord.testkit";
import { shapeView } from "./deploysView";
import { DEPLOY_OUTPUT_TAIL_MAX } from "@codecast/shared/contracts/deploys";

// ct-112105: a line deploy whose runner exited before its first step sat at requested for two hours (dp-5862), its
// output kept nowhere and its machine unnamed. The runner now reports its exit with the output's tail until the server
// takes it, and the claim of its line_deploy command names the machine. Synthetic data only.

async function lineDeploy(s: Awaited<ReturnType<typeof setup>>, shortId: string, over: Record<string, any> = {}) {
  return await s.t.run(async (ctx) => ctx.db.insert("deploys", {
    short_id: shortId, workspace: s.ws, team_id: s.ids.team, target: "production", status: "requested", trigger: "role",
    source: "line", event_ids: [], carries: [], created_at: Date.now() - 60_000, updated_at: Date.now() - 60_000, ...over,
  }));
}

const row = (s: Awaited<ReturnType<typeof setup>>, id: any) => s.t.run(async (ctx) => ctx.db.get(id));

describe("the runner's exit report", () => {
  test("fails a deploy still at requested, keeps the tail, and a second copy changes nothing", async () => {
    const s = await setup();
    const id = await lineDeploy(s, "dp-901", { machine: "intern-box" });
    const body = { api_token: s.tokens.ana, deploy: "dp-901", exited: 1, output: "building\nError: app/deploy.sh: line 12: wrangler: not found\n", note: "app/deploy.sh: line 12: wrangler: not found" };
    const first = await s.t.mutation(api.deploys.report, body);
    expect(first.status).toBe("failed");
    const after = (await row(s, id))!;
    expect(after.status).toBe("failed");
    expect(after.note).toBe("The deploy's runner on intern-box exited 1 before its first step: app/deploy.sh: line 12: wrangler: not found");
    expect(after.output_tail).toBe(body.output);
    expect(after.finished_at).toBeNumber();

    // The answer to the first was lost, so the runner sends it again: nothing it wrote moves.
    const second = await s.t.mutation(api.deploys.report, body);
    expect(second.status).toBe("failed");
    const again = (await row(s, id))!;
    expect({ status: again.status, note: again.note, output_tail: again.output_tail, finished_at: again.finished_at })
      .toEqual({ status: after.status, note: after.note, output_tail: after.output_tail, finished_at: after.finished_at });
  });

  test("a deploy whose send began keeps its status and note, and gains the tail", async () => {
    const s = await setup();
    const id = await lineDeploy(s, "dp-902", { status: "running", entered: "send", note: "waiting for CI" });
    await s.t.mutation(api.deploys.report, { api_token: s.tokens.ana, deploy: "dp-902", exited: 1, output: "the run stopped\n", note: "the run stopped" });
    const after = (await row(s, id))!;
    expect(after.status).toBe("running");
    expect(after.note).toBe("waiting for CI");
    expect(after.output_tail).toBe("the run stopped\n");
  });

  test("a deploy that died before its send fails when it has no run on record, which nothing could resume", async () => {
    const s = await setup();
    const id = await lineDeploy(s, "dp-908", { status: "running", note: "waiting for CI", machine: "intern-box" });
    expect((await s.t.mutation(api.deploys.report, { api_token: s.tokens.ana, deploy: "dp-908", exited: 1, note: "timed out" })).status).toBe("failed");
    expect((await row(s, id))!.note).toBe("The deploy's runner on intern-box exited 1 before its send: timed out");
  });

  test("a report with neither a status nor an exit is refused, and the old status report still works", async () => {
    const s = await setup();
    const id = await lineDeploy(s, "dp-903");
    await expect(s.t.mutation(api.deploys.report, { api_token: s.tokens.ana, deploy: "dp-903" })).rejects.toThrow(/names a status/);
    await s.t.mutation(api.deploys.report, { api_token: s.tokens.ana, deploy: "dp-903", status: "failed", note: "Stopped at Send: exited 1" });
    expect((await row(s, id))!).toMatchObject({ status: "failed", note: "Stopped at Send: exited 1" });
  });
});

describe("who reports on a deploy", () => {
  test("its sender, its machine's owner and an admin; another member's report changes nothing", async () => {
    const s = await setup();
    const id = await lineDeploy(s, "dp-905", { status: "running", action: "rollback", started_by: { kind: "person", name: "Ana", user_id: s.ids.ana }, device_id: "cy-box" });
    await s.t.run(async (ctx) => {
      await ctx.db.insert("devices", { user_id: s.ids.cy, device_id: "cy-box", label: "cy-box", last_seen: 1, created_at: 1 } as any);
    });
    const report = (who: "ana" | "ben" | "cy", over: Record<string, any>) => s.t.mutation(api.deploys.report, { api_token: s.tokens[who], deploy: "dp-905", ...over } as any);
    const before = await row(s, id);
    for (const over of [{ status: "cancelled" }, { status: "live", sha: "f".repeat(40) }, { exited: 1, output: "x" }]) {
      await expect(report("ben", over)).rejects.toThrow("sent by someone else");
    }
    expect(await row(s, id)).toEqual(before);
    await report("ana", { status: "running", note: "sending" });
    await report("cy", { status: "running", note: "still sending" });
    await s.t.run(async (ctx) => {
      const m = (await ctx.db.query("team_memberships").collect()).find((x) => x.user_id === s.ids.ben)!;
      await ctx.db.patch(m._id, { role: "admin" });
    });
    expect((await report("ben", { status: "failed", note: "ended by hand" })).status).toBe("failed");
  });
});

describe("the output tail", () => {
  test("keeps the last DEPLOY_OUTPUT_TAIL_MAX characters; deploys.get hands it out and a list row does not", async () => {
    const s = await setup();
    const id = await lineDeploy(s, "dp-904");
    const output = `${"x".repeat(DEPLOY_OUTPUT_TAIL_MAX)}\nthe cause\n`;
    await s.t.mutation(api.deploys.report, { api_token: s.tokens.ana, deploy: "dp-904", exited: 2, output });
    const after = (await row(s, id))!;
    expect(after.output_tail).toHaveLength(DEPLOY_OUTPUT_TAIL_MAX);
    expect(after.output_tail!.endsWith("\nthe cause\n")).toBe(true);
    const got = await s.t.query(api.deploys.get, { api_token: s.tokens.ana, ref: "dp-904" });
    expect(got!.output_tail).toBe(after.output_tail);
    const listed = await s.t.run(async (ctx) => shapeView(ctx, (await ctx.db.get(id))!, linkReaderFor(ctx, s.ids.ana)));
    expect("output_tail" in listed).toBe(false);
  });
});

describe("the claim names the machine", () => {
  async function claimSetup(status: "requested" | "live") {
    const s = await setup();
    const id = await lineDeploy(s, "dp-905", { status });
    const command = await s.t.run(async (ctx) => {
      await ctx.db.insert("devices", { user_id: s.ids.ana, device_id: "dev-0c621d6e", label: "macOS - intern-box", hostname: "intern-box-m4pro.local", platform: "darwin", display_name: "intern-box-m4pro", last_seen: Date.now() } as any);
      return await ctx.db.insert("daemon_commands", { user_id: s.ids.ana, command: "line_deploy", args: JSON.stringify({ deploy: "dp-905", root: "/src/union" }), created_at: Date.now(), target_device_id: "dev-0c621d6e" });
    });
    return { s, id, command };
  }

  test("a granted claim of its line_deploy command writes the machine's name and device on the deploy", async () => {
    const { s, id, command } = await claimSetup("requested");
    const claim = await s.t.mutation(api.users.claimDaemonCommand, { api_token: s.tokens.ana, command_id: command, boot_id: "boot-1", device_id: "dev-0c621d6e" });
    expect(claim.claimed).toBe(true);
    expect((await row(s, id))!).toMatchObject({ status: "requested", machine: "intern-box-m4pro", device_id: "dev-0c621d6e" });
    const got = await s.t.query(api.deploys.get, { api_token: s.tokens.ana, ref: "dp-905" });
    expect(got!.machine).toBe("intern-box-m4pro");
  });

  test("a named cloud host reads by its name, as the Devices page shows it, and a device with no row by its id", async () => {
    const s = await setup();
    const id = await lineDeploy(s, "dp-906");
    const other = await lineDeploy(s, "dp-907");
    const [cloud, unknown] = await s.t.run(async (ctx) => {
      await ctx.db.insert("devices", { user_id: s.ids.ana, device_id: "dev-line3", label: "Linux - ip-10-0-1-5", hostname: "ip-10-0-1-5.ec2.internal", platform: "linux", is_remote: true, cloud_host: { name: "union-line-3" }, last_seen: Date.now() } as any);
      const cmd = (deploy: string, device: string) => ctx.db.insert("daemon_commands", { user_id: s.ids.ana, command: "line_deploy", args: JSON.stringify({ deploy, root: "/src/union" }), created_at: Date.now(), target_device_id: device });
      return [await cmd("dp-906", "dev-line3"), await cmd("dp-907", "dev-gone")];
    });
    await s.t.mutation(api.users.claimDaemonCommand, { api_token: s.tokens.ana, command_id: cloud, boot_id: "boot-1", device_id: "dev-line3" });
    await s.t.mutation(api.users.claimDaemonCommand, { api_token: s.tokens.ana, command_id: unknown, boot_id: "boot-2", device_id: "dev-gone" });
    expect((await row(s, id))!.machine).toBe("Union Line 3");
    expect((await row(s, other))!.machine).toBe("dev-gone");
  });

  test("a closed deploy keeps the machine it had", async () => {
    const { s, id, command } = await claimSetup("live");
    await s.t.mutation(api.users.claimDaemonCommand, { api_token: s.tokens.ana, command_id: command, boot_id: "boot-1", device_id: "dev-0c621d6e" });
    expect((await row(s, id))!.machine).toBeUndefined();
  });
});
