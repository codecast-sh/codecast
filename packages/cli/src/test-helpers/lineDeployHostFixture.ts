// Stands in for cast in lineDeployHosted.test.ts (ct-112276), run as `bun lineDeployHostFixture.ts <cast args>`:
//   line deploy hosted dp-N  the real host (hostClaimedDeploy), whose child is this fixture again
//   line deploy run dp-N     a deploy run: it holds the line-deploy run's runner claim as `cast workflow run` does, prints,
//                            waits for $FIX_DIR/go, then exits $FIX_EXIT (1 by default) with a cause on stderr
//   daemon dp-N <root>       a daemon taking line_deploy (startLineDeploy, tmuxDeployPanes over plain tmux), then idling until killed
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "../proc.js";
import { hostClaimedDeploy, postExitReport, startLineDeploy, tmuxDeployPanes, type RunCast } from "../lineDeployRunner.js";
import { claimRun } from "../workflow/runResume.js";

const env = process.env;
const dir = env.FIX_DIR!;
const self = [process.execPath, import.meta.path];
const [a, b, c, deploy, root] = process.argv.slice(2);
const mark = (name: string, body = "") => fs.writeFileSync(path.join(dir, name), body);

if (a === "line" && b === "deploy" && c === "hosted") {
  const code = await hostClaimedDeploy({ deploy, root: env.CODECAST_CWD || process.cwd(), cast: self, report: postExitReport(env.FIX_SITE!, env.FIX_TOKEN!) });
  process.exit(code);
} else if (a === "line" && b === "deploy" && c === "run") {
  claimRun(env.FIX_RUN_ID!);
  mark("run.pid", String(process.pid));
  console.log("Running ./app/deploy.sh");
  while (!fs.existsSync(path.join(dir, "go"))) await Bun.sleep(20);
  if (env.FIX_EXIT === "0") { console.log("deploy went live"); process.exit(0); }
  console.error("Error: app/deploy.sh: line 12: wrangler: command not found");
  process.exit(1);
} else if (a === "daemon") {
  const [ref, checkout] = [b, c];
  const tmux = (args: string[]) => {
    const r = spawnSync("tmux", args, { env: { ...process.env }, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`tmux ${args[0]}: ${r.stderr}`);
    return String(r.stdout);
  };
  const panes = tmuxDeployPanes({
    tmux,
    type: async (target, line) => { tmux(["send-keys", "-t", `=${target}:`, "-l", line]); tmux(["send-keys", "-t", `=${target}:`, "Enter"]); },
    sizeArgs: ["-x", "200", "-y", "50"],
    cast: { cmd: self[0], prefixArgs: self.slice(1) },
    env: Object.fromEntries(["FIX_DIR", "FIX_SITE", "FIX_TOKEN", "FIX_EXIT", "FIX_RUN_ID", "CODECAST_DIR"].filter((k) => env[k] !== undefined).map((k) => [k, env[k]!])),
  });
  // The daemon's runCastCommand without killGroup: the child stays in the daemon's process group.
  const runCast: RunCast = (argv, o) => new Promise((resolve) => {
    const child = spawn(self[0], [...self.slice(1), ...argv], { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => o.onOutput(String(d)));
    child.stderr.on("data", (d) => o.onOutput(String(d)));
    child.on("exit", (code) => resolve({ code, stderr: "" }));
  });
  const log = (line: string) => fs.appendFileSync(path.join(dir, "daemon.log"), `${line}\n`);
  const reply = await startLineDeploy(JSON.stringify({ deploy: ref, root: checkout }), { siteUrl: env.FIX_SITE!, token: env.FIX_TOKEN!, log, runCast, panes });
  mark("daemon.reply", JSON.stringify(reply));
  setInterval(() => {}, 60_000);
} else {
  console.error(`lineDeployHostFixture: unknown command ${process.argv.slice(2).join(" ")}`);
  process.exit(2);
}
