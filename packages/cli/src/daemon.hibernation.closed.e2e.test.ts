import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { clearSessionTrackingForKill, hibernateSessionNow, trackSessionPaneForTests } from "./daemon.js";
import { hasTmux } from "./tmux.js";
import { sessionSocketName, tmuxSocketDir } from "./tmuxRoute.js";

for (const state of ["absent", "stale"]) {
  test.skipIf(!hasTmux())(`named restart finds no live pane when the socket is ${state}`, async () => {
    const id = crypto.randomUUID();
    const name = `cc-gone-${process.pid}`;
    const socket = path.join(tmuxSocketDir(), sessionSocketName(name));
    expect(process.env.TMUX_TMPDIR).toBeTruthy();
    fs.mkdirSync(tmuxSocketDir(), { recursive: true, mode: 0o700 });
    if (state === "stale") {
      const bind = spawnSync("python3", ["-I", "-c",
        "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()", socket]);
      expect(bind.status).toBe(0);
      expect(fs.statSync(socket).isSocket()).toBe(true);
    }
    trackSessionPaneForTests(id, name, { status: "idle" });
    try {
      expect(await hibernateSessionNow(id)).toEqual({
        result: "skipped_no-live-pane", error: "not parked: no-live-pane",
      });
      expect(fs.existsSync(socket)).toBe(false);
    } finally {
      clearSessionTrackingForKill(id);
      if (state === "stale") fs.rmSync(socket, { force: true });
    }
  }, 60_000);
}
