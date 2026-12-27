/** `cast browser open` on a dev page, whose browser stops taking connections once the page is open. */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { devSessionFile } from "@codecast/shared/contracts/devSession";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { ownTempFolder } from "../test-helpers/ownTempFolder.js";
import { runVerb } from "./cliEngine.js";
import { engineHome } from "./engine.js";
import { writeState } from "./instance.js";
import { writeBoundTarget } from "./pinnedTab.js";

ownTempFolder();

const TARGET = "2BE86883491FD502B8D986C164423006";
const URL_ = "http://localhost:3207/inbox";
const changed = ["CAST_BROWSER_ENGINE", "AGENT_BROWSER_SOCKET_DIR", "OPENED"] as const;
const before = Object.fromEntries(changed.map((name) => [name, process.env[name]]));
let state: IsolatedCodecastDir;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  state = isolateCodecastDir("open-sign-in-");
  const opened = path.join(state.dir, "opened");
  const engine = path.join(state.dir, "engine");
  const tabs = JSON.stringify({ success: true, data: { tabs: [{ tabId: "t1", targetId: TARGET, url: URL_, active: true }] } });
  fs.writeFileSync(engine, `#!/bin/sh\ncase "$1 $2" in\n"tab list") echo '${tabs}' ;;\n"open "*) : > "$OPENED"; echo "Dev page" ;;\neval*) exit 1 ;;\nesac\n`, { mode: 0o755 });
  Object.assign(process.env, { CAST_BROWSER_ENGINE: engine, AGENT_BROWSER_SOCKET_DIR: path.join(state.dir, "engine-state"), OPENED: opened });

  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const { pathname } = new URL(req.url);
      if (pathname === "/json/version") return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/x` });
      if (pathname === "/json/list") return Response.json([{ id: TARGET, type: "page", url: URL_ }]);
      if (!fs.existsSync(opened) && srv.upgrade(req, { data: undefined })) return;
      return new Response("busy", { status: 503 });
    },
    websocket: { message(ws, raw) { ws.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { targetInfos: [] } })); } },
  });
  writeState({ pid: process.pid, port: server.port!, wsUrl: `ws://127.0.0.1:${server.port}/devtools/browser/x`, userDataDir: state.dir, headless: true, sourceProfile: null, channel: "chrome", startedAt: Date.now(), activeTargetId: null });
  writeBoundTarget("s1", TARGET);
  // Reaped a moment ago, so this open looks for no one else's tabs.
  fs.mkdirSync(engineHome(), { recursive: true });
  fs.writeFileSync(path.join(engineHome(), "reap.stamp"), String(Date.now()));
  fs.mkdirSync(path.dirname(devSessionFile(state.dir, 3207)), { recursive: true });
  fs.writeFileSync(devSessionFile(state.dir, 3207), JSON.stringify({ pid: process.pid, secret: "invented" }));
});
afterAll(() => {
  server.stop(true);
  for (const name of changed) before[name] === undefined ? delete process.env[name] : (process.env[name] = before[name]);
  state.restore();
});

test("the open succeeds, names the page, and says the sign-in failed", async () => {
  const out: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...line) => void out.push(line.join(" ")));
  const write = spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => (out.push(String(chunk)), true)) as never);
  let code: number;
  try {
    code = await runVerb("open", [URL_, "--no-shot"], { session: "s1" });
  } finally {
    log.mockRestore();
    write.mockRestore();
  }
  const said = out.join("\n");
  expect(said).toContain("Dev page");
  expect(said).toContain("the page is open, but signing in to it failed: ");
  expect(said).toContain(TARGET.slice(0, 8));
  expect(said).not.toContain("invented");
  expect(code).toBe(0);
}, 30_000);
