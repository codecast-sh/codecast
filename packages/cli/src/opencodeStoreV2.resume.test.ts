// Resuming an OpenCode session whose store this codecast cannot read must not rebuild it. The resume asks whether the
// store lacks the session, and "lacks" means every store was read and none holds it. A store with neither set of
// tables is not that: rebuilding would create a second session from the conversation and fork the person's history.
// The rebuild starts by asking the server for the conversation's export, so a request there is what the test counts.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { hibernationConcurrencyForTests as daemon } from "./daemon.js";
import { defaultConfigDir } from "./config/configDir.js";
import { opencodePassHarness } from "./test-helpers/opencodePass.js";
import { addV1Message, createV1Store } from "./test-helpers/opencodeV2Store.js";

// The directory daemon.ts read its config from when it loaded, before the harness points CODECAST_DIR at its own.
const configFile = path.join(defaultConfigDir(), "config.json");
const { openStore } = opencodePassHarness("oc-v2-resume-");

let requests = 0;
let exportServer: ReturnType<typeof Bun.serve>;
let savedConfig: string | null = null;
beforeAll(() => {
  savedConfig = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : null;
  exportServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      requests++;
      return Response.json({ error: "conversation not found" });
    },
  });
});
afterAll(() => {
  exportServer.stop(true);
  if (savedConfig === null) fs.rmSync(configFile, { force: true });
  else fs.writeFileSync(configFile, savedConfig);
});
afterEach(() => { requests = 0; });

// A session id the resume refuses once it is past the rebuild decision (it is not a `ses_` id), so a run that gets that
// far stops there and never starts a pane. The store lookup takes any string.
// A refused id is remembered, so each test asks about its own.
let asked = 0;
const freshSession = () => `not-an-opencode-session-${++asked}`;

async function resume(sessionId: string): Promise<boolean> {
  fs.writeFileSync(configFile, JSON.stringify({ user_id: "user", auth_token: "test-token", convex_url: `http://127.0.0.1:${exportServer.port}` }));
  return daemon.autoResumeSession(sessionId, "", {}, undefined, "conv-resume", "opencode", { userInitiated: true });
}

test("a store with neither set of tables is not a store that lacks the session: no rebuild is asked for", async () => {
  const db = openStore();
  db.run("CREATE TABLE something_else (id TEXT)");
  db.close();
  expect(await resume(freshSession())).toBe(false);
  expect(requests).toBe(0);
});

test("a store that was read and does not hold the session is rebuilt from the conversation", async () => {
  const db = openStore();
  createV1Store(db);
  db.close();
  expect(await resume(freshSession())).toBe(false);
  expect(requests).toBe(1);
});

test("a store that holds the session is resumed as it is", async () => {
  const db = openStore();
  createV1Store(db);
  const id = freshSession();
  db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/repo', 't', 1, 1)").run(id);
  addV1Message(db, { id: "msg_1", session: id, role: "user", text: "hi", at: 1 });
  db.close();
  expect(await resume(id)).toBe(false);
  expect(requests).toBe(0);
});
