import { describe, expect, test } from "bun:test";
import type { Exec } from "../lineMerge.js";
import { pushDefaultBranch } from "./landPush";

// The push that moves the default branch at a direct landing: the machine's own login by default, or one GitHub App's
// token from --push-token-command, carried in the environment and never in argv.

const TIP = "ab".repeat(20);
// Built at runtime: push protection refuses a literal shaped like a GitHub token, fake ones included.
const TOKEN = ["ghs", "TESTTOKEN123"].join("_");

function recorder(tokenRun: { status: number; stdout: string; stderr?: string } = { status: 0, stdout: `${TOKEN}\n` }) {
  const calls: Array<{ cmd: string; args: string[]; env: Record<string, string> }> = [];
  const exec: Exec = (cmd, args, _cwd, env) => {
    calls.push({ cmd, args, env: env ?? {} });
    return cmd === "bash" ? { stderr: "", ...tokenRun } : { status: 0, stdout: "", stderr: "" };
  };
  return { exec, calls };
}

describe("pushDefaultBranch", () => {
  test("with no token command it is the machine's own push to origin, as before", () => {
    const r = recorder();
    expect(pushDefaultBranch(r.exec, "/t", { tip: TIP, into: "main", repository: "o/r" }).status).toBe(0);
    expect(r.calls).toEqual([{ cmd: "git", args: ["push", "--no-follow-tags", "origin", `${TIP}:refs/heads/main`], env: { CODECAST_SHIP_PUSH: "1" } }]);
  });

  test("with one, the App's token goes in an Authorization header through the environment, never in argv", () => {
    const r = recorder();
    expect(pushDefaultBranch(r.exec, "/t", { tip: TIP, into: "main", repository: "acme/app", tokenCommand: "mint-token" }).status).toBe(0);
    const [mint, push] = r.calls;
    expect(mint).toMatchObject({ cmd: "bash", args: ["-c", "mint-token"] });
    expect(push!.args).toEqual(["push", "--no-follow-tags", "https://github.com/acme/app.git", `${TIP}:refs/heads/main`]);
    expect(push!.args.join(" ")).not.toContain(TOKEN);
    expect(push!.env).toMatchObject({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_TERMINAL_PROMPT: "0" });
    expect(Buffer.from(push!.env.GIT_CONFIG_VALUE_0!.replace("AUTHORIZATION: basic ", ""), "base64").toString()).toBe(`x-access-token:${TOKEN}`);
  });

  test("a token command that fails or prints nothing pushes nothing, and never repeats what it printed", () => {
    for (const run of [{ status: 1, stdout: "secret-ish output\n" }, { status: 0, stdout: "\n" }, { status: 0, stdout: "two words\n" }]) {
      const r = recorder(run);
      const out = pushDefaultBranch(r.exec, "/t", { tip: TIP, into: "main", repository: "o/r", tokenCommand: "mint-token" });
      expect(out.status).toBe(2);
      expect(out.stderr).not.toContain(run.stdout.trim() || "\u0000");
      expect(r.calls.filter((c) => c.cmd === "git")).toEqual([]);
    }
  });

  test("a failed token command's last stderr line is the reason given, not only its exit code", () => {
    const r = recorder({ status: 1, stdout: "", stderr: "line: app token try 1: slow\nline: no Union Line app token after 2 tries in 100s: the Vault gave no key\n" });
    const out = pushDefaultBranch(r.exec, "/t", { tip: TIP, into: "main", repository: "o/r", tokenCommand: "mint-token" });
    expect(out.status).toBe(2);
    expect(out.stderr).toBe("the push token command exited 1 (line: no Union Line app token after 2 tries in 100s: the Vault gave no key), so nothing was pushed");
  });
});
