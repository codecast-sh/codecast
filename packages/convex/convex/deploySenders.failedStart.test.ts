// A send its machine takes and fails before any step began goes to the target's `fallback_workflow` on GitHub.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { SKIP_SENDER_MS } from "./deploySenders";
import { requestTargetDeployCore } from "./deployTargetRequest";
import { CLI, MAC, REPO, sha, TOKEN, world } from "./deploySendersFallback.testkit";

setDefaultTimeout(120_000);

describe("a machine that takes a send and cannot start it", () => {
  // dp-10337 to dp-10351, Dec 31: the Main Mac read as online while its calls to the backend timed out.
  test("a send its machine fails before any step began is cut on GitHub, by its failure report or its runner's exit", async () => {
    const late = "The codecast backend timed out after 45000ms on /cli/deploys/get";
    for (const body of [{ status: "failed", note: `Stopped at a step: ${late}\nmore` }, { exited: 1, output: `${late}\n`, note: late }]) {
      const w = await world();
      await w.patchCommand({ claimed_at: Date.now(), claimed_by: "boot-1" });
      const report = (over: Record<string, unknown> = {}) => w.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: "dp-1", device_id: MAC, ...body, ...over } as any);
      expect(await report()).toEqual({ short_id: "dp-1", status: "requested", moved_to: "GitHub" });
      const d = await w.dp();
      expect(d).toMatchObject({ status: "requested", dispatch: { state: "queued", workflow: "cut-cli-release.yml" } });
      expect(d.note).toStartWith("Mac - main-mac failed before its first step (");
      expect(d.note).toContain(late);
      expect(d.note).not.toContain("more");
      expect(await w.next()).toEqual({ sending: "dp-1" });
      // The runner's exit after its failure report changes nothing.
      expect(await report({ status: undefined, exited: 1 })).toMatchObject({ status: "requested" });
    }
  });

  // dp-10371, Dec 31: its machine's run was never recorded, and neither was its failure.
  test("a runner that ends before the send with no run on record goes to GitHub; one whose run or send is on record stays", async () => {
    for (const [fields, moved] of [[{}, true], [{ entered: "send" }, false], [{ sent_at: 1 }, false], [{ run: true }, false]] as const) {
      const w = await world();
      const { run, ...rest } = fields as { run?: boolean };
      const run_id = run ? await w.t.run((ctx) => ctx.db.insert("workflow_runs", { user_id: w.user, status: "running", node_statuses: [], created_at: 1, updated_at: 1 } as any)) : undefined;
      await w.patchDeploy({ status: "running", ...rest, ...(run_id ? { run_id } : {}) });
      const r = await w.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: "dp-1", device_id: MAC, exited: 1, note: "timed out" } as any);
      expect(r).toEqual(moved ? { short_id: "dp-1", status: "requested", moved_to: "GitHub" } : { short_id: "dp-1", status: "running" });
      expect((await w.dp()).dispatch?.state).toBe(moved ? "queued" : undefined);
      if (moved) expect((await w.dp()).note).toBe("Mac - main-mac failed before its send (timed out): cutting on GitHub");
    }
  });

  // dp-10394, Dec 31: the machine could not fetch the commit, and its failure report timed out.
  test("an exit whose output says the machine stopped the send stands in for the failure report that never came", async () => {
    const stop = "device cannot fetch commit: this checkout does not hold c57be43 and origin did not provide it; nothing was sent";
    const output = `▶ Send\n  ${stop}\n  ✗ failed (exit 1)\nThe codecast backend timed out after 45000ms on /cli/deploys/get\n`;
    const { fallback_workflow: _f, ...plain } = CLI;
    for (const [opts, fields, over, status] of [
      [{}, {}, {}, "GitHub"],
      [{ target: plain }, {}, {}, "failed"],
      [{}, { sent_at: 1 }, {}, "running"],
      [{}, { send_phase: "publishing" }, {}, "running"],
      [{}, {}, { output: "▶ Send\nuploading\n" }, "running"],
      [{}, {}, { exited: 0 }, "running"],
      [{}, {}, { device_id: "bbbb2222c0ffee02" }, "running"],
    ] as const) {
      const w = await world(opts);
      await w.patchDeploy({ status: "running", entered: "send", ...fields });
      const r = await w.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: "dp-1", device_id: MAC, exited: 1, output, note: "timed out", ...over } as any);
      expect(r).toMatchObject(status === "GitHub" ? { status: "requested", moved_to: "GitHub" } : { status });
      const d = await w.dp();
      expect(d.dispatch?.state).toBe(status === "GitHub" ? "queued" : undefined);
      if (status === "GitHub") expect(d.note).toBe(`Mac - main-mac stopped the send (${stop}): cutting on GitHub`);
      if (status === "failed") expect(d.note).toBe(`Stopped at Send: ${stop}`);
      if (status !== "running") expect(d.output_tail).toBe(output);
    }
  });

  test("a failure once a step began, a clean exit, another machine's report, a rollback or no fallback stays as it was", async () => {
    const { fallback_workflow: _f, ...plain } = CLI;
    for (const [opts, fields, over, status] of [
      [{}, { status: "running" }, {}, "failed"],
      [{}, {}, { status: undefined, exited: 0 }, "requested"],
      [{}, {}, { device_id: "bbbb2222c0ffee02" }, "failed"],
      [{}, { action: "rollback" }, {}, "failed"],
      [{ target: plain }, {}, {}, "failed"],
    ] as const) {
      const w = await world(opts);
      await w.patchDeploy(fields);
      const r = await w.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: "dp-1", device_id: MAC, status: "failed", note: "Stopped at a step: CI failed", ...over } as any);
      expect(r).toEqual({ short_id: "dp-1", status });
      expect((await w.dp()).dispatch).toBeUndefined();
    }
  });
});

// dp-10408, Dec 31: the mobile sender was cut off for two hours and its command expired unread.
test("a send that expired unread is asked of its machine again once it is back, when nothing else can take it", async () => {
  const { fallback_workflow: _f, ...plain } = CLI;
  const expired = { executed_at: Date.now(), error: "expired_ttl" };
  for (const [seen, command, deploy, again] of [
    [0, expired, {}, true],
    [60 * 60_000, expired, {}, false],
    [0, { executed_at: Date.now() }, {}, false],
    [0, {}, {}, false],
    [0, expired, { status: "running", entered: "send" }, false],
    [0, expired, { status: "cancelled" }, false],
  ] as const) {
    const w = await world({ target: plain, macSeen: Date.now() - seen });
    await w.patchCommand(command);
    await w.patchDeploy({ created_at: Date.now() - 60 * 60_000, ...deploy });
    const first = await w.command();
    expect(await w.sweep()).toEqual({ moved: again ? ["dp-1 to Mac - main-mac again"] : [] });
    const commands = await w.t.run((ctx) => ctx.db.query("daemon_commands").collect());
    expect(commands.length).toBe(again ? 2 : 1);
    if (!again) continue;
    expect(commands[1]).toMatchObject({ command: "line_deploy", args: first!.args, target_device_id: MAC });
    expect(commands[1]!.executed_at).toBeUndefined();
    expect(await w.dp()).toMatchObject({ status: "requested", send_command: commands[1]!._id });
    // The new one is on its way: the next sweep asks nothing more.
    expect(await w.sweep()).toEqual({ moved: [] });
  }
});

// dp-10417, Dec 31: its Send could not read the deploy, and its run was on record.
test("a step that could not read its deploy ran nothing, so the send is cut on GitHub; once the send is entered it fails", async () => {
  const note = "Stopped at a step: The codecast backend timed out after 45000ms on /cli/deploys/get; it may be overloaded.";
  for (const [fields, said, moved] of [
    [{}, note, true],
    [{ entered: "send" }, note, false],
    [{ sent_at: 1 }, note, false],
    [{}, note.replace("/cli/deploys/get", "/cli/line/deploy/report"), false],
  ] as const) {
    const w = await world();
    const run_id = await w.t.run((ctx) => ctx.db.insert("workflow_runs", { user_id: w.user, status: "running", node_statuses: [], created_at: 1, updated_at: 1 } as any));
    await w.patchDeploy({ status: "running", run_id, ...fields });
    const r = await w.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: "dp-1", device_id: MAC, status: "failed", note: said } as any);
    expect(r).toMatchObject(moved ? { status: "requested", moved_to: "GitHub" } : { status: "failed" });
    expect((await w.dp()).dispatch?.workflow).toBe(moved ? "cut-cli-release.yml" : undefined);
  }
});

test("an automatic send skips a machine that just could not take one, and only for a while", async () => {
  const w = await world({ macSeen: 0 });
  const auto = (over: Record<string, unknown> = {}) => w.t.run((ctx) => requestTargetDeployCore(ctx as any, w.user, { team_id: w.team, repository: REPO, target: "cli", sha: sha(3), auto: true, ...over } as any));
  const commands = async () => (await w.t.run((ctx) => ctx.db.query("daemon_commands").collect())).length;
  await w.sweep(); // offline: dp-1 goes to GitHub
  expect((await w.dp()).dispatch?.workflow).toBe("cut-cli-release.yml");
  const end = (short: string, fields: Record<string, unknown> = {}) => w.patchDeploy({ status: "failed", ...fields }, short);
  await end("dp-1");

  await auto();
  const d = await w.dp("dp-2");
  expect(d).toMatchObject({ status: "requested", sha: sha(3), dispatch: { state: "queued", workflow: "cut-cli-release.yml" }, note: "Its machine could not send dp-1: cutting on GitHub" });
  expect([d.device_id, d.send_command, await commands()]).toEqual([undefined, undefined, 1]);
  await end("dp-2");

  // A person's press asks the machine.
  await auto({ auto: false });
  expect((await w.dp("dp-3")).device_id).toBe(MAC);
  expect(await commands()).toBe(2);
  await end("dp-3");

  // dp-2 went straight to GitHub, so it is no evidence once dp-1 is old.
  await end("dp-1", { created_at: Date.now() - SKIP_SENDER_MS - 1 });
  await auto();
  expect(await w.dp("dp-4")).toMatchObject({ device_id: MAC });
  expect((await w.dp("dp-4")).dispatch).toBeUndefined();
});
