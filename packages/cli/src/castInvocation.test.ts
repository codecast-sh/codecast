import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveCastInvocation } from "./castInvocation.js";

test("a compiled binary runs itself again through its own path, never `cast` off PATH (ct-98253)", () => {
  const binary = process.execPath;
  expect(resolveCastInvocation(["bun", "/$bunfs/root/codecast", "flow", "run"], binary)).toEqual({ cmd: binary, prefixArgs: [] });
  expect(resolveCastInvocation(["bun", "B:/~BUN/root/codecast.exe", "_daemon"], binary)).toEqual({ cmd: binary, prefixArgs: [] });
});

/** Runs `fn` with launchd's PATH and an installed cast that only ~/.local/bin holds. */
function withInstalledCast(fn: (cast: string) => void): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cast-installed-"));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  try {
    const cast = path.join(home, ".local", "bin", "cast");
    fs.mkdirSync(path.dirname(cast), { recursive: true });
    fs.writeFileSync(cast, "#!/bin/sh\n", { mode: 0o755 });
    Object.assign(process.env, { HOME: home, PATH: "/usr/bin:/bin" });
    fn(cast);
  } finally {
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("a compiled binary whose file an upgrade removed falls back to the installed cast, by its full path", () => {
  withInstalledCast((cast) => expect(resolveCastInvocation(["bun", "/$bunfs/root/codecast", "_daemon"], "/opt/homebrew/Cellar/codecast/0.0.1/bin/cast")).toEqual({ cmd: cast, prefixArgs: [] }));
});

test("from source, bun runs the entry beside this module", () => {
  const entry = path.join(import.meta.dir, "main.ts");
  const { cmd, prefixArgs } = resolveCastInvocation(["/opt/bun", entry, "flow"], "/opt/bun");
  expect(cmd).toBe("/bin/sh");
  expect(prefixArgs.slice(-2)).toEqual(["/opt/bun", entry]);
  expect(prefixArgs[1]).toContain('"$0" --no-env-file --cwd');
  expect(resolveCastInvocation(["/Users/x/.bun/bin/bun", entry, "flow"], "/Users/x/.bun/bin/bun").prefixArgs.slice(-2)).toEqual(["/Users/x/.bun/bin/bun", entry]);
});

test("compiled and started with ssh's PATH (/usr/bin:/bin), a self-spawn reaches the binary (ct-98253)", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-invocation-")));
  try {
    const probe = path.join(dir, "probe.ts");
    fs.writeFileSync(probe, [
      `import { spawnSync } from "node:child_process";`,
      `import { resolveCastInvocation } from ${JSON.stringify(path.join(import.meta.dir, "castInvocation.ts"))};`,
      `if (process.argv[2] === "child") { console.log("child ran"); process.exit(0); }`,
      `const { cmd, prefixArgs } = resolveCastInvocation();`,
      `const r = spawnSync(cmd, [...prefixArgs, "child"], { encoding: "utf-8" });`,
      `console.log(JSON.stringify({ cmd, status: r.status, out: r.stdout, error: r.error?.message }));`,
    ].join("\n"));
    const bin = path.join(dir, "probe");
    const built = spawnSync(process.execPath, ["build", "--compile", probe, "--outfile", bin], { encoding: "utf-8" });
    expect(built.status, built.stderr).toBe(0);
    const ran = spawnSync(bin, [], { encoding: "utf-8", env: { PATH: "/usr/bin:/bin", HOME: dir } });
    expect(JSON.parse(ran.stdout)).toEqual({ cmd: bin, status: 0, out: "child ran\n" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("from the npm dist, node runs its own entry, not the installed cast, with no bun-only flag (node exits 9 on --no-env-file)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-node-entry-"));
  try {
    const entry = path.join(dir, "main.js");
    fs.writeFileSync(entry, "");
    const argv = ["/usr/local/bin/node", path.join(dir, "daemon.js")];
    withInstalledCast(() => {
      // A module folder without an entry, and node's missing import.meta.dir.
      for (const moduleDir of [path.join(dir, "elsewhere"), undefined]) {
        expect(resolveCastInvocation(argv, argv[0], { moduleDir })).toEqual({ cmd: argv[0]!, prefixArgs: [entry] });
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("node, with no module folder and no entry beside argv, uses the installed cast", () => {
  withInstalledCast((cast) => expect(resolveCastInvocation(["/usr/local/bin/node", "/missing/dist/daemon.js"], "/usr/local/bin/node", { moduleDir: undefined })).toEqual({ cmd: cast, prefixArgs: [] }));
});

test("from source, a self-spawn in a checkout never loads that checkout's .env (dp-5502)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-envfile-"));
  try {
    fs.writeFileSync(path.join(dir, ".env"), "CAST_ENVFILE_PROBE=leaked\n");
    const script = path.join(dir, "probe.ts");
    fs.writeFileSync(script, `console.log(process.env.CAST_ENVFILE_PROBE ?? "clean")`);
    const { cmd, prefixArgs } = resolveCastInvocation([process.execPath, path.join(import.meta.dir, "main.ts")], process.execPath);
    const ran = spawnSync(cmd, [...prefixArgs.slice(0, -1), script], { cwd: dir, encoding: "utf-8" });
    expect(ran.stdout.trim()).toBe("clean");
    const control = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf-8" });
    expect(control.stdout.trim()).toBe("leaked");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a process whose source folder was removed uses the installed cast, by its full path", () => {
  withInstalledCast((cast) => expect(resolveCastInvocation([process.execPath, "/missing/source/main.ts"], process.execPath, { moduleDir: "/missing/source" })).toEqual({ cmd: cast, prefixArgs: [] }));
});
