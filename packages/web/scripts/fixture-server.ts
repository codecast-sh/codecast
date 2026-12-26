// Starts the web app in fixture mode (plugins/fixtureMode.ts): invented data,
// no backend, no account. `cast dev --fixture` runs it as this package's
// `dev:fixture` script, and docs-shots-dev.sh runs it for the docs images.
// Arguments go to vite: `bun scripts/fixture-server.ts --port 3290`.
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fixtureEnv } from "../plugins/fixtureMode";

const WEB = resolve(import.meta.dir, "..");
const vite = spawn(join(WEB, "node_modules/.bin/vite"), [...process.argv.slice(2), "--strictPort", "--host", "127.0.0.1"], {
  cwd: WEB,
  env: fixtureEnv(process.env, WEB) as NodeJS.ProcessEnv,
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => vite.kill(signal));
vite.on("error", (e) => { console.error(e.message); process.exit(1); });
vite.on("exit", (code) => process.exit(code ?? 1));
