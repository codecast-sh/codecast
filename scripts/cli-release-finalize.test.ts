import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { finalizeArgs, withPublishClaim } from "./cli-release-finalize";

test("only workflow inputs travel from the cut and the manifest stays one argument", () => {
  const artifact_manifest = JSON.stringify({ name: "a b", version: "1.2.3" });
  const args = finalizeArgs({ version: "1.2.3", source_commit: "a".repeat(40), artifact_manifest, uploaded_after: "today", ci_verdict: "{}", dry_run: true });
  expect(args.filter(a => a === "--input")).toHaveLength(7);
  expect(args).toContain("artifact_manifest=" + artifact_manifest);
  expect(args).toContain("dry_run=true");
});

test("the workflow must win the publication claim before its first write", async () => {
  const workflow = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/finalize-cli-release.yml", import.meta.url), "utf8")) as any;
  const steps = workflow.jobs.finalize.steps;
  const gate = steps.findIndex((s: any) => s.run?.includes("PUBLISH_SOCKET"));
  expect(gate).toBeGreaterThan(0);
  // GitHub also passes deploy=dp-N, but has no local socket.
  expect(steps[gate].if).toBe("${{ vars.CLI_RELEASE_RUNNER == 'codecast' }}");
  expect(steps[gate + 1].name).toBe("Stage immutable release objects");
  const script = steps[gate].run.slice(steps[gate].run.indexOf('if [[ -n "$DEPLOY"'));
  for (const allowed of [false, true]) {
    let claims = 0;
    await withPublishClaim(async () => { claims++; return allowed; }, async socket => {
      const claim = () => Bun.spawn(["bash", "-ec", script], { env: { PATH: process.env.PATH, PUBLISH_SOCKET: socket, DEPLOY: "dp-2", DRY_RUN: "false" }, stderr: "ignore" }).exited;
      expect((await claim()) === 0).toBe(allowed);
      expect(await claim()).not.toBe(0);
      expect(claims).toBe(1);
      return 0;
    });
  }
});

test.skipIf(process.platform !== "linux")("Linux runs the newer workflow on the older source and stops when its send moved", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "finalize-test-"));
  const sha = "a".repeat(40);
  const workflow = "b".repeat(40);
  const inputs = { workflow_ref: workflow, version: "1.2.3", source_commit: sha, artifact_manifest: "{}", uploaded_after: "today", ci_verdict: "{}", dry_run: false };
  writeFileSync(join(root, "bun"), `#!/bin/bash
[[ "$CODECAST_NO_AUTO_UPDATE" == 1 ]] || exit 4
[[ "$*" == *"line deploy send-phase dp-2 preparing" ]] && { echo "$INPUTS"; exit 0; }
[[ "$*" == *"line deploy send-phase dp-2 publishing" && "$MOVED" == no ]]
`, { mode: 0o755 });
  writeFileSync(join(root, "cast"), `#!/bin/bash
set -eu
[[ "$1 $2 $3" == "ci run ${workflow}" && "$*" == *"--input source_commit=${sha}"* && "$*" == *"--input deploy=dp-2"* ]] || exit 3
for arg in "$@"; do
  if [[ "$arg" == publish_socket=* ]]; then socket="\${arg#*=}"; fi
done
curl -fs --unix-socket "$socket" -X POST http://localhost/publish
echo published
`, { mode: 0o755 });
  for (const MOVED of ["no", "yes"]) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "cli-release-finalize.ts"), workflow], {
      cwd: root, env: { HOME: root, PATH: root + ":/usr/bin:/bin", CAST_DEPLOY_ID: "dp-2", MOVED, INPUTS: JSON.stringify(inputs) },
      stdout: "pipe", stderr: "inherit",
    });
    expect(await new Response(child.stdout).text()).toBe(MOVED === "no" ? "published\n" : "");
    expect(await child.exited).toBe(MOVED === "no" ? 0 : 22);
  }
});

test("the Mac queue and shell phase commands disable updates only in the source CLI", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "source-cli-"));
  const env = { HOME: root, PATH: root + ":/usr/bin:/bin", CAST_DEPLOY_ID: "dp-7", CODECAST_NO_AUTO_UPDATE: "0" };
  writeFileSync(join(root, "bun"), `#!/bin/bash
[[ "$CODECAST_NO_AUTO_UPDATE" == 1 ]] || exit 4
case "$*" in
  *"line deploy queue-finalize dp-7") [[ "$(cat)" == '{"version":"1.2.3"}' ]] ;;
  *"line deploy send-phase dp-7 preparing") exit 0 ;;
  *) exit 5 ;;
esac
`, { mode: 0o755 });
  const queue = 'import { queueFinalize } from "./cli-release-finalize"; process.exit(await queueFinalize(process.cwd(), { version: "1.2.3" }))';
  expect(await Bun.spawn([process.execPath, "-e", queue], { cwd: import.meta.dir, env }).exited).toBe(0);
  const phase = 'source ./deploy-phase.sh && deploy_phase preparing && [[ "$CODECAST_NO_AUTO_UPDATE" == 0 ]]';
  expect(await Bun.spawn(["bash", "-ec", phase], { cwd: import.meta.dir, env }).exited).toBe(0);
});

test("a moved send stops before checking Expo or starting a desktop cut", async () => {
  const { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "send-phase-"));
  for (const dir of ["scripts", "packages/mobile/scripts"]) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ["scripts/deploy-phase.sh", "scripts/cut-desktop-release.sh", "packages/mobile/scripts/ota.sh"]) {
    copyFileSync(join(import.meta.dir, "..", file), join(root, file));
  }
  writeFileSync(join(root, "git"), '#!/bin/bash\n[[ "$*" == "rev-parse --show-toplevel" ]] && pwd\n', { mode: 0o755 });
  writeFileSync(join(root, "bun"), `#!/bin/bash
[[ "$CODECAST_NO_AUTO_UPDATE" == 1 && "$*" == *"line deploy send-phase dp-2 preparing" ]] && exit 77
exit 4
`, { mode: 0o755 });
  for (const name of ["mobile", "desktop"]) {
    const child = Bun.spawn(["bash", "scripts/deploy-phase.sh", name, "a".repeat(40)], {
      cwd: root, env: { HOME: root, PATH: root + ":/usr/bin:/bin", CAST_DEPLOY_ID: "dp-2", EAS: "false" },
    });
    expect(await child.exited).toBe(77);
  }
});
