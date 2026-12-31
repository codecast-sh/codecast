// The compiled binary runs itself again as `cast -- <verb> …` (selfExec.ts). The options after the verb must be read:
// with `--own-copy` lost, the daemon's second try at a run's copy asked to execute the run instead (ct-122920).
// Twice below, since bun running a source file takes the first `--` for itself; a compiled cast gets the one it is given.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

test("an option after `--` and the verb is read", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-separator-")));
  try {
    fs.mkdirSync(path.join(home, ".codecast"));
    fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "t", convex_url: "http://127.0.0.1:9" }));
    const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "main.ts"), "--", "--", "workflow", "run-daemon", "run-none", "--own-copy"], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1", CODECAST_NO_AUTO_UPDATE: "1" }, stdout: "pipe", stderr: "pipe", timeout: 50_000, killSignal: "SIGKILL",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ out: out.trim(), code, err: code ? err : "" }).toEqual({ out: "run-none: nothing noted", code: 0, err: "" });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
