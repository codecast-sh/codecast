/**
 * `cast dev`: start (or reuse) this checkout's dev servers and print where
 * they answer. The engine is workspace/dev.ts; this is its argv and output.
 */

import * as fs from "node:fs";
import type { Command } from "commander";
import type { PublishDeps } from "../castApi.js";
import { spawn } from "../proc.js";
import { fmt, icons } from "../colors.js";
import { commandGroup } from "../commandGroupLookup.js";
import { exitForApproval, isNeedsApproval } from "../secrets/approval.js";
import { loadProjectEnv, type VaultMap } from "../secrets/projectMap.js";
import { vaultSession } from "../secrets/vaultSession.js";
import { detectFixtureService, FIXTURE_SCRIPT } from "./detect.js";
import { resolveManifest } from "./resolver.js";
import {
  checkoutRoot, devServices, ensureService, readRecord, serviceStatus, stopService,
  type DevService, type DevStatus, type StartOptions,
} from "./dev.js";
import { countOption } from "../argChecks.js";

const FIXTURE_NAME = "web-fixture";
/** Clear of the ports projects give their own dev servers. */
const FIXTURE_PORTS = { base: 3600, range: 200 };

/**
 * What `cast dev --fixture` starts: the project's `dev:fixture` script and
 * nothing else. It gets no [vault] env, since a copy that needs no account
 * needs no secret either, and it throws where the project has no such script:
 * starting the ordinary dev server in its place would hand an agent that asked
 * for invented data a page signed in as the person.
 */
export function fixtureStart(checkout: string, names: string[]): { service: DevService; manifest: ReturnType<typeof resolveManifest> } {
  if (names.length) throw new Error(`--fixture starts one server of its own and takes no service name (got ${names.join(", ")})`);
  const spec = detectFixtureService(checkout);
  if (!spec) throw new Error(`this project has no test copy: its web app's package.json has no "${FIXTURE_SCRIPT}" script. Nothing was started`);
  const manifest = resolveManifest(checkout);
  return {
    service: { name: FIXTURE_NAME, spec, portName: "fixture", fixture: true },
    manifest: { ...manifest, vault: undefined, ports: { ...manifest.ports, fixture: FIXTURE_PORTS } },
  };
}

function loadServices(names: string[]): { checkout: string; manifest: ReturnType<typeof resolveManifest>; services: DevService[] } {
  const checkout = checkoutRoot();
  const manifest = resolveManifest(checkout);
  const all = devServices(manifest);
  if (all.length === 0) {
    console.error(`${fmt.error(icons.cross)} this project declares no dev server and none was detected`);
    console.error(fmt.muted(`  declare one in .codecast/workspace.toml:`));
    console.error(fmt.muted(`    [services.web]\n    mode = "isolated"\n    start = "bun run dev --port $PORT_WEB"\n    port = "web"`));
    process.exit(1);
  }
  const unknown = names.filter((n) => !all.some((s) => s.name === n));
  if (unknown.length) {
    console.error(`${fmt.error(icons.cross)} no service named ${unknown.join(", ")} (have: ${all.map((s) => s.name).join(", ")})`);
    process.exit(1);
  }
  return { checkout, manifest, services: names.length ? all.filter((s) => names.includes(s.name)) : all };
}

/**
 * The project's [vault] env for one `cast dev`: read once, and only when a
 * server is about to start. Each gap is named with its fix and the server
 * starts without it, unless its [vault] line is required. A read Ask first
 * holds stops `cast dev` with the decision to wait on (NEEDS_APPROVAL_EXIT)
 * before that server starts, required or not.
 */
export function vaultEnv(deps: PublishDeps, map: VaultMap | undefined, say: (line: string) => void): StartOptions["secretEnv"] {
  if (!map) return undefined;
  let loading: Promise<Record<string, string>> | undefined;
  const load = async () => {
    let got: Awaited<ReturnType<typeof loadProjectEnv>>;
    try {
      got = await loadProjectEnv(deps, map, vaultSession() ?? undefined);
    } catch (err) {
      const why = `could not read the [vault] secrets: ${err instanceof Error ? err.message : String(err)}`;
      if (Object.values(map).some((b) => b.required)) throw new Error(why);
      say(`${why}. Starting without them`);
      return {};
    }
    if (isNeedsApproval(got)) exitForApproval(got, undefined, false);
    for (const gap of got.gaps.filter((g) => !g.required)) say(`${gap.line}. Starting without it`);
    const blocking = got.gaps.filter((g) => g.required);
    if (blocking.length) throw new Error(`required in [vault]: ${blocking.map((g) => g.line).join("; ")}`);
    return got.env;
  };
  return () => (loading ??= load());
}

/** The services, with the test copy among them once `cast dev --fixture` started it here. */
function loadStarted(names: string[]): ReturnType<typeof loadServices> {
  const checkout = checkoutRoot();
  const fixture = readRecord(checkout, FIXTURE_NAME)?.fixture ? detectFixtureService(checkout) : null;
  if (!fixture) return loadServices(names);
  const service: DevService = { name: FIXTURE_NAME, spec: fixture, portName: "fixture", fixture: true };
  const rest = names.filter((n) => n !== FIXTURE_NAME);
  if (names.length && !rest.length) return { checkout, manifest: resolveManifest(checkout), services: [service] };
  const loaded = loadServices(rest);
  return { ...loaded, services: names.length && rest.length === names.length ? loaded.services : [...loaded.services, service] };
}

function printStatus(s: DevStatus): void {
  const name = s.name.padEnd(8);
  switch (s.state) {
    case "started":
    case "running":
      console.log(`${fmt.success(icons.check)} ${name} ${fmt.highlight(s.record.url)}  ${fmt.muted(`${s.state === "started" ? "started" : "already running"}, pid ${s.record.pid}`)}`);
      break;
    case "external":
      console.log(`${fmt.success(icons.check)} ${name} ${fmt.highlight(s.url)}  ${fmt.muted("already answering on this checkout's port (not started by cast dev)")}`);
      break;
    case "shared":
      console.log(`${fmt.success(icons.check)} ${name} ${fmt.highlight(s.url)}  ${fmt.muted("shared")}`);
      break;
    case "stopped":
      console.log(`${fmt.muted("-")} ${name} ${fmt.muted(s.stoppedBy ? `stopped by the codecast daemon at ${new Date(s.stoppedBy.at).toLocaleString()}: ${s.stoppedBy.reason}` : "stopped")}`);
      break;
    case "failed":
      console.log(`${fmt.error(icons.cross)} ${name} ${s.reason}`);
      if (s.record) console.log(fmt.muted(`  command: ${s.record.command}\n  log: ${s.record.log}`));
      if (s.logTail) console.log(s.logTail.split("\n").map((l) => fmt.muted(`  | ${l}`)).join("\n"));
      break;
  }
}

function loadFixture(names: string[]): ReturnType<typeof loadServices> {
  const checkout = checkoutRoot();
  try {
    const { service, manifest } = fixtureStart(checkout, names);
    return { checkout, manifest, services: [service] };
  } catch (err) {
    console.error(`${fmt.error(icons.cross)} ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/** A server cast did not start on the test copy's port may be a signed-in one, so it never passes for the test copy. */
export function ownFixtureOnly(s: DevStatus): DevStatus {
  return s.state === "external"
    ? { name: s.name, state: "failed", reason: `port ${s.port} (PORT_FIXTURE) already answers, and cast dev --fixture did not start it` }
    : s;
}

export function registerDevCommand(program: Command, deps: PublishDeps): void {
  const dev = program
    .command("dev")
    .argument("[service...]", "Services to start (default: all)")
    .description(commandGroup("dev").description)
    .option("--fixture", "Start a test copy of the web app over invented data: no account, no backend")
    .option("--timeout <sec>", "Seconds to wait for each server to answer")
    .option("--json", "Output JSON")
    .addHelpText("after", `
Services come from .codecast/workspace.toml ([services.<name>]), or are detected.

  cast dev                   start (or reuse) every service and print each URL
  cast dev web               only the service named web
  cast dev --fixture         a test copy of the web app over invented data, with no
                             account and no backend (the web app's ${FIXTURE_SCRIPT} script)
  cast dev status            what runs here, starting nothing
  cast dev logs web -n 200   the last 200 lines of web's output (-f to follow)
  cast dev stop web

The daemon stops a server whose checkout is gone, whose runner crashed, or that
had no client (an open tab counts) for 2 hours awake; cast dev starts it again.`)
    .action(async (names: string[], o: { fixture?: boolean; timeout?: string; json?: boolean }) => {
      const timeoutSec = o.timeout === undefined ? undefined : Number(o.timeout);
      if (timeoutSec !== undefined && !(timeoutSec > 0)) {
        console.error(`${fmt.error(icons.cross)} --timeout takes seconds, like --timeout 120, not '${o.timeout}'`);
        process.exit(1);
      }
      const { checkout, manifest, services } = o.fixture ? loadFixture(names) : loadServices(names);
      const secretEnv = vaultEnv(deps, manifest.vault, (line) => console.error(fmt.warning(`  ${line}`)));
      const results: DevStatus[] = [];
      for (const svc of services) {
        const found = await ensureService(svc, {
          checkout, manifest, secretEnv,
          timeoutSec,
          onWait: o.json ? undefined : (s, sec) => console.log(fmt.muted(`  ${s.name}: waiting for it to answer (${sec}s)`)),
          onNote: o.json ? undefined : (line) => console.log(fmt.muted(`  ${line}`)),
        });
        const status = o.fixture ? ownFixtureOnly(found) : found;
        results.push(status);
        if (!o.json) printStatus(status);
      }
      if (o.json) console.log(JSON.stringify(results, null, 2));
      else if (results.some((r) => r.state === "started" || r.state === "running")) {
        const signsIn = o.fixture ? "" : ", which signs it in";
        console.log(fmt.muted(`  open it with cast browser open <url>${signsIn}; show your human with cast preview <url>`));
      }
      if (results.some((r) => r.state === "failed")) process.exit(1);
    });

  dev.command("status")
    .argument("[service...]")
    .description("Show which dev servers run in this checkout, without starting any")
    .option("--json", "Output JSON")
    .action(async (names: string[], o: { json?: boolean }) => {
      const { checkout, manifest, services } = loadStarted(names);
      const results = await Promise.all(services.map((s) => serviceStatus(s, checkout, manifest)));
      if (o.json) console.log(JSON.stringify(results, null, 2));
      else results.forEach(printStatus);
    });

  dev.command("stop")
    .argument("[service...]")
    .description("Stop dev servers cast dev started in this checkout")
    .action(async (names: string[]) => {
      const { checkout, services } = loadStarted(names);
      for (const svc of services) {
        const stopped = await stopService(svc, checkout);
        console.log(stopped ? `${fmt.success(icons.check)} ${svc.name} stopped` : fmt.muted(`- ${svc.name} was not running`));
      }
    });

  dev.command("reap")
    .description("Stop dev servers nobody can use: tree gone, runner crashed, or no client for 2h (the daemon runs this)")
    .option("--dry-run", "Say what would stop, stop nothing")
    .action(async (o: { dryRun?: boolean }) => {
      const { reapDevServers } = await import("./devReap.js");
      const lines = await reapDevServers({ dryRun: o.dryRun, log: (line) => console.log(line) });
      if (lines.length === 0) console.log("nothing to reap");
    });

  dev.command("logs")
    .argument("[service]")
    .description("Print a dev server's output")
    .option("-n, --lines <n>", "Lines from the end", countOption, 80)
    .option("-f, --follow", "Keep printing as it writes")
    .action((name: string | undefined, o: { lines: number; follow?: boolean }) => {
      const { checkout, services } = loadStarted(name ? [name] : []);
      if (services.length > 1) {
        console.error(`${fmt.error(icons.cross)} name the service whose output to print: ${services.map((s) => s.name).join(", ")}`);
        console.error(fmt.muted(`  cast dev logs ${services[0].name}`));
        process.exit(1);
      }
      const record = readRecord(checkout, services[0].name);
      if (!record || !fs.existsSync(record.log)) {
        console.error(`${fmt.error(icons.cross)} ${services[0].name} has no log here; start it with cast dev`);
        process.exit(1);
      }
      const child = spawn("tail", ["-n", String(o.lines), ...(o.follow ? ["-f"] : []), record.log], { stdio: "inherit" });
      child.on("exit", (code) => process.exit(code ?? 0));
    });
}
