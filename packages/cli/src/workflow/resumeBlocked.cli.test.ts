// `cast workflow run-daemon` on a run its machine cannot take up again: the run is failed with why, never left reading
// running (ct-104339 read running for 29 hours in a deleted checkout). Against a stub backend and a stand-in gh.
import { expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const MAIN = path.join(import.meta.dir, "../main.ts");
const DEVICE_MODULE = path.join(import.meta.dir, "../remote/device.ts");

/** Runs run-daemon on `run` and returns what it posted, by route. `gh` is what the stand-in prints for the pull request. */
async function pickUp(run: Record<string, unknown>, gh = "OPEN") {
  const posts: Array<{ route: string; body: any }> = [];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "resume-blocked-"));
  // A flow kept in the checkout: its pushed source cannot be read without it, so its graph is gone too.
  const workflow = { name: "change", slug: "change", source: `digraph change { graph [extends="./base.cast"] }`, nodes: [], edges: [] };
  let device = "";
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const route = new URL(req.url).pathname;
      const body = await req.json().catch(() => ({}));
      if (route === "/cli/workflow-runs/get") return Response.json({ run: { _id: "run-1", status: "running", current_node_id: "land", runner_device: device, task_short_id: "ct-901", primary_conversation_id: "conv_run", node_statuses: [{ node_id: "start", status: "completed", completed_at: 1 }], ...run }, workflow });
      posts.push({ route, body: structuredClone(body) });
      return Response.json({ ok: true });
    },
  });
  fs.mkdirSync(path.join(home, ".codecast"));
  fs.mkdirSync(path.join(home, "bin"));
  fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
  fs.writeFileSync(path.join(home, "bin", "gh"), `#!/bin/sh\necho ${gh}\n`, { mode: 0o755 });
  const env = { PATH: `${path.join(home, "bin")}:${process.env.PATH}`, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1" };
  try {
    // The machine's id comes from a key it keeps in its home, and only the run's own machine fails the run.
    device = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `console.log((await import(${JSON.stringify(DEVICE_MODULE)})).deviceId())`], { cwd: home, env }).stdout.toString().trim();
    const child = Bun.spawn([process.execPath, "--no-env-file", MAIN, "workflow", "run-daemon", "run-1"], {
      cwd: home, env, stdout: "pipe", stderr: "pipe", timeout: 30_000, killSignal: "SIGKILL",
    });
    const [code, , err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, err, failed: posts.find((p) => p.route === "/cli/workflow-runs/progress" && p.body.run_status === "failed")?.body, note: posts.find((p) => p.route === "/cli/work/comment")?.body };
  } finally {
    server.stop(true);
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const PR = { repository: "acme/app", number: 5528 };

test("its checkout is gone, and its flow with it: the run is failed, not left running", async () => {
  const r = await pickUp({ project_path: "/nowhere/cs-1" });
  expect(r.code).toBe(1);
  expect(r.failed).toMatchObject({ current_node_id: "land", fail_reason: "cannot resume on this machine: its checkout /nowhere/cs-1 is gone" });
  // The server says this one on the task itself (convex machineDeaths.ts).
  expect(r.note).toBeUndefined();
}, 40_000);

test("a pull request the server could not see is closed: the run is failed and its task told", async () => {
  const r = await pickUp({ project_path: os.tmpdir(), pr: PR, pr_unseen: true }, "CLOSED");
  expect(r.failed).toMatchObject({ fail_reason: "cannot resume on this machine: its pull request acme/app#5528 is closed" });
  expect(r.note).toMatchObject({ short_id: "ct-901", conversation_id: "conv_run", text: "Not resumed: its pull request acme/app#5528 is closed. The run stays failed. If the change is still wanted, start a new run." });
}, 40_000);
