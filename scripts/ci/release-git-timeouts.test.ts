import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(readFileSync(new URL("../../.github/workflows/finalize-cli-release.yml", import.meta.url), "utf8")) as any;
const step = (name: string): string => workflow.jobs.finalize.steps.find((s: any) => s.name === name).run;
const validate = step("Validate immutable release identity and source");
const tag = step("Tag the source commit");

function repo() {
  const cwd = mkdtempSync(join(tmpdir(), "release-http-"));
  const env = { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, env });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "source");
  return { cwd, env, git };
}

// Exercise Git's HTTP client against both a silent peer and a response that
// takes longer than the limit while continuously making progress.
const full = process.env.RELEASE_TEST_FULL_MINUTE === "1";
test("finalize drops silent Git peers and keeps slow transfers", async () => {
  const { cwd, env, git } = repo();
  const config = validate.split("git fetch")[0].split("\n").filter(l => l.includes("git config --local http.lowSpeed"));
  expect(config).toHaveLength(2);
  expect(Bun.spawnSync(["bash", "-ec", config.join("\n")], { cwd, env }).exitCode).toBe(0);
  expect(git("config", "--local", "http.lowSpeedLimit")).toBe("1");
  expect(git("config", "--local", "http.lowSpeedTime")).toBe("60");
  const seconds = full ? 60 : 2;
  if (!full) git("config", "--local", "http.lowSpeedTime", String(seconds));
  const sha = git("rev-parse", "HEAD");
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 120,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/silent/")) return new Promise<Response>(() => {});
      if (path.endsWith("/HEAD")) return new Response("ref: refs/heads/main\n");
      return new Response(new ReadableStream({
        async start(controller) {
          for (let i = 0; i < (seconds + 2) * 2; i++) {
            controller.enqueue(new TextEncoder().encode(`${sha}\trefs/heads/branch-${i}\n`));
            await Bun.sleep(500);
          }
          controller.close();
        },
      }), { headers: { "Content-Type": "text/plain" } });
    },
  });
  try {
    const run = async (args: string[]) => {
      const start = Date.now();
      const child = Bun.spawn(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe", timeout: (seconds + 12) * 1000 });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code, out, err, elapsed: Date.now() - start };
    };
    const silent = server.url + "silent";
    const [slow, ...stalled] = await Promise.all([
      run(["ls-remote", server.url + "slow"]), run(["ls-remote", silent]),
      run(["fetch", silent, "main"]), run(["push", silent, "HEAD:refs/tags/v1.0.0"]),
    ]);
    if (full) console.log("Git elapsed ms (moving, silent ls-remote, fetch, push)", [slow, ...stalled].map(r => r.elapsed));
    expect(slow.code, slow.err).toBe(0);
    expect(slow.out).toContain("refs/heads/branch-0");
    expect(slow.elapsed).toBeGreaterThan(seconds * 1000);
    for (const r of stalled) {
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/Operation too slow|curl 28/i);
      expect(r.elapsed).toBeLessThan((seconds + 6) * 1000);
    }
  } finally {
    server.stop(true);
  }
}, full ? 85_000 : 20_000);

test("an unknown tag lookup stops, and losing a successful push reply never repeats the push", () => {
  const { cwd, env, git } = repo();
  const source = git("rev-parse", "HEAD");
  git("init", "--bare", "-q", "remote.git");
  git("remote", "add", "origin", join(cwd, "remote.git"));
  git("push", "-q", "origin", "main");
  // The real Git performs the local push. Only its reply is lost.
  writeFileSync(join(cwd, "git"), `#!/bin/bash
export PATH="$ORIGINAL_PATH"
if [[ "$1" == ls-remote && "$MODE" == lookup ]]; then exit 128; fi
if [[ "$1" == push ]]; then
  echo push >> "$HOME/pushes"
  git "$@" || exit $?
  exit 128
fi
exec git "$@"
`, { mode: 0o755 });
  const attempt = (mode: string, checkout = cwd) => Bun.spawnSync(["bash", "-c", tag], { cwd: checkout, env: {
    ...env, PATH: cwd + ":" + env.PATH, ORIGINAL_PATH: env.PATH, MODE: mode, SOURCE_COMMIT: source,
    RELEASE_VERSION: "1.2.3", GITHUB_STEP_SUMMARY: join(cwd, "summary"),
  } });
  expect(attempt("lookup").exitCode).toBe(128);
  expect(git("ls-remote", "--tags", "origin")).toBe("");
  expect(attempt("push").exitCode).toBe(128);
  expect(git("--git-dir=remote.git", "rev-parse", "v1.2.3^{commit}")).toBe(source);
  git("init", "-q", "retry");
  git("-C", "retry", "remote", "add", "origin", join(cwd, "remote.git"));
  expect(attempt("retry", join(cwd, "retry")).exitCode).toBe(0);
  expect(readFileSync(join(cwd, "pushes"), "utf8")).toBe("push\n");
});
