// Linux half of a server-routed cut. Only data crosses machines. The local CLI runs
// the checked-in workflow, which asks this process before its first public write.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deployCauseLine, sendResourceFailure } from "../packages/shared/contracts/lineDeploy";

export type FinalizeInputs = {
  version: string;
  source_commit: string;
  workflow_ref: string;
  artifact_manifest: string;
  uploaded_after: string;
  ci_verdict: string;
  dry_run: boolean;
};

export function finalizeArgs(inputs: Omit<FinalizeInputs, "workflow_ref">): string[] {
  const { version, source_commit, artifact_manifest, uploaded_after, ci_verdict, dry_run } = inputs;
  return Object.entries({ version, source_commit, artifact_manifest, uploaded_after, wait_minutes: "30", ci_verdict,
    ...(dry_run ? { dry_run: "true" } : {}) }).flatMap(([key, value]) => ["--input", `${key}=${value}`]);
}

// The checkout already has the release's CLI. A self-update must never interrupt its handoff.
const sourceEnv = () => ({ ...process.env, CODECAST_NO_AUTO_UPDATE: "1" });

export async function queueFinalize(repo: string, inputs: FinalizeInputs): Promise<number> {
  const deploy = process.env.CAST_DEPLOY_ID;
  if (!deploy) throw new Error("--linux server needs a CLI deploy");
  return Bun.spawn(["bun", join(repo, "packages/cli/src/index.ts"), "line", "deploy", "queue-finalize", deploy],
    { cwd: repo, env: sourceEnv(), stdin: new TextEncoder().encode(JSON.stringify(inputs)), stdout: "inherit", stderr: "inherit" }).exited;
}

// The workflow runs with a temporary HOME. Keep the machine's login outside it. A
// private socket lets only this job ask the parent to claim publication for it.
export async function withPublishClaim(claim: () => Promise<boolean>, run: (socket: string) => Promise<number>) {
  const socket = join(mkdtempSync(join(tmpdir(), "cast-finalize-")), "publish.sock");
  let attempted = false;
  const server = Bun.serve({
    unix: socket,
    idleTimeout: 90,
    async fetch(request) {
      if (attempted || request.method !== "POST") return new Response(null, { status: 409 });
      attempted = true;
      return new Response(null, { status: await claim() ? 204 : 409 });
    },
  });
  try {
    return await run(socket);
  } finally {
    server.stop(true);
  }
}

async function finalize(sha: string, deploy: string) {
  if (process.platform !== "linux" || !deploy || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Expected a Linux deploy at a main commit");
  const phase = (name: string) => Bun.spawn(["bun", "packages/cli/src/index.ts", "line", "deploy", "send-phase", deploy, name],
    { env: sourceEnv(), stdout: "pipe", stderr: "inherit" });
  const prep = phase("preparing");
  const data = await new Response(prep.stdout).text();
  if (await prep.exited !== 0) throw new Error("Could not take the Linux send");
  const inputs: FinalizeInputs = JSON.parse(data);
  if (inputs.workflow_ref !== sha) throw new Error("The cut and Linux name different workflow revisions");
  return withPublishClaim(async () => (await phase("publishing").exited) === 0, async socket => {
    const out = join(dirname(socket), "ci");
    const job = Bun.spawn(["cast", "ci", "run", inputs.workflow_ref, "--unsandboxed", "--out", out, "--repo", process.cwd(),
      "--workflow", ".github/workflows/finalize-cli-release.yml", "--config", join(process.cwd(), ".codecast/release/finalize.toml"),
      ...finalizeArgs(inputs), "--input", `deploy=${deploy}`, "--input", `publish_socket=${socket}`],
      { stdout: "inherit", stderr: "inherit" });
    const code = await job.exited;
    if (code !== 0) {
      // cast ci prints a verdict. The failing command's output stays in the masked job log.
      const log = Bun.file(join(out, "jobs/finalize.log"));
      const tail = await log.slice(Math.max(0, log.size - 256_000)).text().catch(() => "");
      // Keep one masked diagnostic, never the job transcript or the CI exit wrapper.
      const errors = tail.split("\n").map(line => line.replace(/^\S+Z /, ""))
        .filter(line => /^(?:##\[error\]|error:|fatal:|fatal error:)/i.test(line) && !line.startsWith("##[error]Process completed with exit code "));
      const cause = sendResourceFailure(tail, code) ?? deployCauseLine(errors.join("\n"));
      if (cause) console.error(cause);
    }
    return code;
  });
}

if (import.meta.main) process.exit(await finalize(process.argv[2] ?? "", process.env.CAST_DEPLOY_ID ?? ""));
