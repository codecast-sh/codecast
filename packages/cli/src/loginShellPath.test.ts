import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { captureLoginShellPath, parseCapturedPath, recordLoginShellPath, withLoginShellPath, LOGIN_PATH_FILENAME } from "./loginShellPath";
import { buildDaemonLauncherScript, shellEscapeForSh } from "./supervision";

describe("parseCapturedPath", () => {
  test("reads only the marked line, past whatever the profile printed", () => {
    expect(parseCapturedPath("Welcome!\n__CAST_LOGIN_PATH__/opt/homebrew/bin:/usr/bin__CAST_LOGIN_PATH__\nbye")).toBe("/opt/homebrew/bin:/usr/bin");
    expect(parseCapturedPath("no marker here")).toBeNull();
    expect(parseCapturedPath("__CAST_LOGIN_PATH____CAST_LOGIN_PATH__")).toBeNull();
  });
});

describe("captureLoginShellPath", () => {
  test("a real login shell answers with a PATH", () => {
    const got = captureLoginShellPath("/bin/sh");
    expect(got).toContain("/");
  });
  test("a shell that does not exist yields null", () => {
    expect(captureLoginShellPath("/nonexistent/shell")).toBeNull();
  });
});

describe("the recorded login PATH", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "login-path-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test.each(["two days old", "missing"] as const)("reading a %s record never starts the shell", (state) => {
    const file = path.join(dir, LOGIN_PATH_FILENAME);
    if (state === "two days old") {
      fs.writeFileSync(file, "/login/bin:/bin\n");
      const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      fs.utimesSync(file, old, old);
    }
    const shell = path.join(dir, "shell");
    fs.writeFileSync(shell, '#!/bin/sh\n: > "$0.ran"\n', { mode: 0o700 });
    const previousShell = process.env.SHELL;
    const user = os.userInfo();
    const loginUser = spyOn(os, "userInfo").mockReturnValue({ ...user, shell });
    try {
      process.env.SHELL = shell;
      const env = { PATH: "/bin:/agent/bin", SHELL: shell };
      const result = withLoginShellPath(env, dir);
      expect(fs.existsSync(shell + ".ran")).toBe(false);
      if (state === "missing") expect(result).toBe(env);
      else expect(result).toEqual({ ...env, PATH: "/login/bin:/bin:/agent/bin" });
    } finally {
      loginUser.mockRestore();
      if (previousShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = previousShell;
    }
  });

  test("a failed refresh keeps the recorded PATH and waits an hour to retry", () => {
    const file = path.join(dir, LOGIN_PATH_FILENAME);
    fs.writeFileSync(file, "/previous/bin\n");
    fs.utimesSync(file, 0, 0);
    const capture = mock((): string | null => null);
    recordLoginShellPath(dir, capture);
    expect(capture).toHaveBeenCalledTimes(1);
    capture.mockReturnValue("/new/bin");
    recordLoginShellPath(dir, capture);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(file, "utf8")).toBe("/previous/bin\n");

    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now + 59 * 60 * 1000);
    try {
      recordLoginShellPath(dir, capture);
      expect(capture).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 61 * 60 * 1000);
      recordLoginShellPath(dir, capture);
      expect(fs.readFileSync(file, "utf8")).toBe("/new/bin\n");
    } finally {
      clock.mockRestore();
    }
  });

  test("capture passes XDG_CONFIG_HOME to the login shell", () => {
    const shell = path.join(dir, "shell");
    fs.writeFileSync(shell, '#!/bin/sh\nprintf "__CAST_LOGIN_PATH__%s__CAST_LOGIN_PATH__\\n" "$XDG_CONFIG_HOME"\n', { mode: 0o700 });
    const previousConfig = process.env.XDG_CONFIG_HOME;
    const configHome = path.join(dir, "custom config");
    try {
      process.env.XDG_CONFIG_HOME = configHome;
      expect(captureLoginShellPath(shell)).toBe(configHome);
    } finally {
      if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousConfig;
    }
  });
});

describe("the daemon launcher", () => {
  test("puts the recorded login PATH ahead of launchd's bare one before exec", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "login-path-"));
    recordLoginShellPath(dir, () => "/fake/mise/shims:/fake/homebrew/bin");
    const file = path.join(dir, LOGIN_PATH_FILENAME);
    const launcher = path.join(dir, "launcher.sh");
    fs.writeFileSync(launcher, buildDaemonLauncherScript({ daemonCommand: `${shellEscapeForSh("/bin/sh")} -c 'echo "$PATH"'`, loginPathFile: file }));
    const out = spawnSync("/bin/sh", [launcher], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    expect(out.stdout.trim()).toBe("/fake/mise/shims:/fake/homebrew/bin:/usr/bin:/bin");

    // No capture recorded: launchd's PATH passes through unchanged.
    fs.rmSync(file);
    const bare = spawnSync("/bin/sh", [launcher], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    expect(bare.stdout.trim()).toBe("/usr/bin:/bin");
  });
});
