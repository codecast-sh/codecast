import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { finalizeArgs, finalizeConfig, renewed, withPublishClaim } from "./cli-release-finalize";

test("the Vault fallback grants only contents, read-only for dry runs", () => {
  const config = (dry: boolean) => Bun.TOML.parse(readFileSync(new URL("../" + finalizeConfig(dry), import.meta.url), "utf8")) as any;
  const live = config(false), dry = config(true);
  expect(live.repository).toBe("codecast-sh/codecast");
  expect(live.secrets.GITHUB_TOKEN.github_app.permissions).toEqual({ contents: "write" });
  live.secrets.GITHUB_TOKEN.github_app.permissions.contents = "read";
  expect(dry).toEqual(live);
});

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

const post = (socket: string, path: string, method = "POST") => fetch(`http://localhost${path}`, { method, unix: socket } as RequestInit);

test("no new token before publication is claimed, after a lost claim, or a second time", async () => {
  for (const claimed of [false, true]) {
    let given = 0;
    await withPublishClaim(async () => claimed, async socket => {
      expect((await post(socket, "/token")).status).toBe(409);
      expect((await post(socket, "/other")).status).toBe(409);
      expect((await post(socket, "/publish")).status).toBe(claimed ? 204 : 409);
      expect((await post(socket, "/token", "GET")).status).toBe(409);
      expect((await post(socket, "/token")).status).toBe(claimed ? 200 : 409);
      expect((await post(socket, "/token")).status).toBe(409);
      return 0;
    }, async () => { given++; return new Response("ghs_new"); });
    expect(given).toBe(claimed ? 1 : 0);
  }
});

test("a machine refused the second token stops, and one that got no answer goes on only while the first lasts", async () => {
  const lasting = { token: "ghs_first", expires_at: Date.now() + 40 * 60_000 };
  const ending = { token: "ghs_first", expires_at: Date.now() + 5 * 60_000 };
  const status = (...a: Parameters<typeof renewed>) => renewed(...a).status;
  expect(status(lasting, { refused: "moved" })).toBe(409);
  expect(status(ending, null)).toBe(503);
  expect(status(lasting, null)).toBe(204);
  // It began on the App's key, whose token the server knows nothing of.
  expect(status(null, null)).toBe(204);
  expect(status(null, { refused: "expired" })).toBe(409);
  expect(status({ refused: "moved" }, { refused: "expired" })).toBe(409);
  const got = renewed(ending, { token: "ghs_second", expires_at: 1 });
  expect([got.status, await got.text()]).toEqual([200, "ghs_second"]);
});

test("the job asks for its new token right before the tag, and everything from the tag on uses it", async () => {
  const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const workflow = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/finalize-cli-release.yml", import.meta.url), "utf8")) as any;
  const steps: any[] = workflow.jobs.finalize.steps;
  const tag = steps.findIndex(s => s.name === "Tag the source commit");
  const step = steps[tag - 1];
  expect(step.name).toBe("Get a new GitHub token");
  // GitHub's own fallback has no socket and no need of one: its token lasts as long as its job.
  expect(step.if).toBe("${{ !inputs.dry_run && vars.CLI_RELEASE_RUNNER == 'codecast' && inputs.deploy != '' }}");
  expect(steps.slice(tag).map(s => s.env?.GH_TOKEN).filter(Boolean).every(t => t === "${{ env.RELEASE_TOKEN || github.token }}")).toBe(true);

  const answers: [Response, number, string][] = [
    [new Response(null, { status: 409 }), 1, "old"], [new Response(null, { status: 503 }), 1, "old"], [new Response("<html>"), 1, "old"],
    [new Response("ghs_a\nX=1"), 1, "old"], [new Response(null, { status: 204 }), 0, "old"], [new Response("ghs_new.a-b_c"), 0, "new"],
  ];
  for (const [answer, code, which] of answers) {
    const root = mkdtempSync(join(tmpdir(), "release-token-"));
    mkdirSync(join(root, "tmp"));
    writeFileSync(join(root, "env"), "");
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", root, ...a]).stdout.toString().trim();
    git("init", "-q");
    git("config", "--local", "http.https://github.com/.extraheader", "AUTHORIZATION: basic old");
    await withPublishClaim(async () => true, async socket => {
      await post(socket, "/publish");
      const run = Bun.spawn(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run], {
        cwd: root, env: { PATH: process.env.PATH, HOME: root, PUBLISH_SOCKET: socket, RUNNER_TEMP: join(root, "tmp"), GITHUB_ENV: join(root, "env") }, stdout: "pipe", stderr: "pipe" });
      const said = await new Response(run.stdout).text() + await new Response(run.stderr).text();
      expect(await run.exited).toBe(code);
      expect(said).not.toContain("ghs_");
      return 0;
    }, async () => answer);
    const basic = which === "new" ? Buffer.from("x-access-token:ghs_new.a-b_c").toString("base64") : "old";
    expect(git("config", "--get-all", "http.https://github.com/.extraheader")).toBe(`AUTHORIZATION: basic ${basic}`);
    expect(readFileSync(join(root, "env"), "utf8")).toBe(which === "new" ? "RELEASE_TOKEN=ghs_new.a-b_c\n" : "");
    expect(Array.from(new Bun.Glob("*").scanSync(join(root, "tmp")))).toEqual([]);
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
[[ "$*" == *"line deploy release-token dp-2" ]] && { [[ -n "$ANSWER" ]] || exit 1; [[ "$ANSWER" != refused ]] || { echo "No release token: dp-2 is not being sent" >&2; exit 3; }; echo "$ANSWER"; exit 0; }
[[ "$*" == *"line deploy send-phase dp-2 publishing" && "$MOVED" == no ]]
`, { mode: 0o755 });
  writeFileSync(join(root, "cast"), `#!/bin/bash
set -eu
[[ "$1 $2 $3" == "ci run ${workflow}" && "$*" == *"--input source_commit=${sha}"* && "$*" == *"--input deploy=dp-2"* ]] || exit 3
for arg in "$@"; do
  if [[ "$arg" == publish_socket=* ]]; then socket="\${arg#*=}"; fi
done
echo "token=\${CAST_RELEASE_TOKEN:-none}"
curl -fs --unix-socket "$socket" -X POST http://localhost/publish
echo "published $(curl -s -w '%{http_code}' --unix-socket "$socket" -X POST http://localhost/token)"
`, { mode: 0o755 });
  for (const [MOVED, ANSWER] of [["no", "refused"], ["no", ""], ["yes", ""], ["no", '{"token":"ghs_given","expires_at":9}']] as const) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "cli-release-finalize.ts"), workflow], {
      cwd: root, env: { HOME: root, PATH: root + ":/usr/bin:/bin", CAST_DEPLOY_ID: "dp-2", MOVED, ANSWER, CAST_RELEASE_TOKEN: "ghs_inherited", INPUTS: JSON.stringify(inputs) },
      stdout: "pipe", stderr: "pipe",
    });
    if (ANSWER === "refused") {
      expect(await new Response(child.stdout).text()).toBe("");
      expect(await new Response(child.stderr).text()).toContain("dp-2 is not being sent");
      expect(await child.exited).toBe(1);
      continue;
    }
    expect((await new Response(child.stdout).text()).trim().split("\n")).toEqual([
      ANSWER ? "GitHub token: given by the server for this release" : "GitHub token: using the Vault fallback because the server gave no answer",
      `token=${ANSWER ? "ghs_given" : "none"}`,
      ...(MOVED === "no" ? [`published ${ANSWER ? "ghs_given200" : "204"}`] : []),
    ]);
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
