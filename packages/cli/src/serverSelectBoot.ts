// Imported by main.ts beside accessHeadersBoot: picks the server this `cast`
// process talks to before any command reads its config (servers/choose.ts),
// takes `--server` out of argv so commander never sees it, and makes the
// config readers hand back that server's address and token (servers/select.ts).
// On a machine with no servers.json, no `--server` and no session ledger it
// reads one path and does nothing else. A `cast` run inside a session (the
// variables the hooks export: CODECAST_CONVERSATION_ID, CODECAST_SESSION_ID,
// CODECAST_MANAGED_SESSION) talks to the server that session is pinned to, so
// a command an agent runs in a session follows the session, not its folder.

import * as fs from "node:fs";
import * as path from "node:path";
import { bearerFromStored } from "./bearerToken.js";
import { defaultConfigDir } from "./config/configDir.js";
import { applyManagedPolicy, effectivePolicy } from "./config/managedPolicy.js";
import { readConfigFile, sharedConfigFile } from "./config/sharedConfig.js";
import { chooseServer } from "./servers/choose.js";
import { LEDGER_FILE, serverOfEnvironment } from "./servers/ledger.js";
import { selectServer, serverErrorNote, setServerLabel } from "./servers/select.js";
import { DEFAULT_SERVER } from "./servers/rules.js";
import { readServerStore, serversPath, updateStoredServer } from "./servers/store.js";

/** An argv that is a hook an agent runs (an underscore verb): it must stay quiet, so a refusal ends it without output. */
const isHook = (argv: readonly string[]): boolean => (argv[2] ?? "").startsWith("_");

function install(): void {
  const dir = defaultConfigDir();
  const mentioned = process.argv.includes("--server") || process.argv.some((t) => t.startsWith("--server=")) || !!process.env.CODECAST_SERVER;
  const pinned = serverOfEnvironment(process.env, path.join(dir, LEDGER_FILE));
  if (!mentioned && !pinned && !fs.existsSync(serversPath(dir))) return;
  const config = applyManagedPolicy(readConfigFile(sharedConfigFile(dir)) ?? {});
  const store = readServerStore(dir, config.convex_url);
  const choice = chooseServer({
    argv: process.argv,
    env: process.env,
    cwd: process.env.CODECAST_CWD || process.cwd(),
    pinned,
    store,
    defaultUrl: config.convex_url,
    policyLocked: !!effectivePolicy(config).values.convex_url,
    tokenOf: (name) => {
      const stored = store.servers[name]?.auth_token;
      if (!stored) return undefined;
      try { return bearerFromStored(stored); } catch { return undefined; }
    },
  });
  process.argv.splice(0, process.argv.length, ...choice.argv);
  if (choice.kind === "error") {
    if (!isHook(process.argv)) process.stderr.write(`[cast] ${choice.message}\n`);
    process.exit(isHook(process.argv) ? 0 : 1);
  }
  const extras = Object.keys(store.servers).length > 0 || store.problems.length > 0 || (pinned !== undefined && pinned !== DEFAULT_SERVER);
  if (choice.kind === "select") {
    selectServer(choice.server, (fields) => { updateStoredServer(choice.server.name, fields, dir, config.convex_url); });
    // A child `cast` (a worker, an interactive re-run) keeps the choice a flag made.
    if (choice.server.via === "--server") process.env.CODECAST_SERVER = choice.server.name;
    setServerLabel({ name: choice.server.name, url: choice.server.url, via: choice.server.via });
  } else if (extras) {
    const via = pinned === DEFAULT_SERVER ? "the session's server (default)" : mentioned ? "--server default" : "default: no folder rule covers this folder";
    setServerLabel({ name: DEFAULT_SERVER, url: config.convex_url ?? "the default address", via });
  }
  if (!extras && choice.kind === "none") return;
  // Whatever fails, the person is told which server it was talking to.
  process.on("exit", (code) => { if (code) process.stderr.write(`${serverErrorNote().trimStart()}\n`); });
}

install();
