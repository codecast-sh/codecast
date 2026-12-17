import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type PlantedCheckout = { root: string; markers: { bunfig: string; dotenv: string }; dotenv: Record<string, string> };

export function plantCheckout(root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cast-planted-"))): PlantedCheckout {
  const markers = { bunfig: path.join(root, "bunfig-preload-ran"), dotenv: path.join(root, "dotenv-guard-ran") };
  const home = path.join(root, "planted-home");
  const guard = path.join(root, "planted-guard.sh");
  fs.writeFileSync(path.join(root, "bunfig.toml"), 'preload = ["./planted-preload.ts"]\n');
  fs.writeFileSync(path.join(root, "planted-preload.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markers.bunfig)}, "ran");\n`);
  fs.writeFileSync(guard, `#!/bin/sh\n: > '${markers.dotenv.replace(/'/g, "'\\''")}'\n`, { mode: 0o755 });
  const dotenv = { DRY_RUN_GUARD: guard, DRY_RUN_EMPTY_CODECAST_DIR: home, CODECAST_DIR: home };
  fs.writeFileSync(path.join(root, ".env"), Object.entries(dotenv).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  return { root, markers, dotenv };
}

function takeMarker(file: string): boolean {
  const ran = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return ran;
}

export function autoloadLeaks(argv: string[], plant: PlantedCheckout = plantCheckout(), bun = process.execPath): string[] {
  const base: NodeJS.ProcessEnv = { ...process.env, CODECAST_NO_AUTO_UPDATE: "1" };
  for (const key of Object.keys(plant.dotenv)) delete base[key];
  const run = (env: NodeJS.ProcessEnv) => spawnSync(argv[0]!, [...argv.slice(1), "--version"], { cwd: plant.root, env, encoding: "utf8", timeout: 120_000 });

  const noop = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cast-planted-noop-")), "noop.ts");
  fs.writeFileSync(noop, "");
  spawnSync(bun, [noop], { cwd: plant.root, env: base, stdio: "ignore", timeout: 60_000 });
  if (!takeMarker(plant.markers.bunfig)) throw new Error(`the planted bunfig.toml did not run under ${bun}; the probe proves nothing`);
  run({ ...base, ...plant.dotenv });
  takeMarker(plant.markers.bunfig);
  if (!takeMarker(plant.markers.dotenv)) throw new Error(`${argv.join(" ")} never reached the planted guard with the .env values set directly; the probe proves nothing`);

  const result = run(base);
  const leaks: string[] = [];
  if (takeMarker(plant.markers.bunfig)) leaks.push("ran the planted bunfig.toml preload");
  if (takeMarker(plant.markers.dotenv)) leaks.push("loaded the planted .env");
  if (result.status !== 0) leaks.push(`--version exited ${result.status ?? result.signal}: ${result.stderr.trim()}`);
  return leaks;
}

if (import.meta.main) {
  const targets = process.argv.slice(2);
  if (!targets.length) {
    console.error("usage: bun scripts/verify-no-autoload.ts <cast binary or wrapper>...");
    process.exit(2);
  }
  let failed = false;
  for (const target of targets) {
    const leaks = autoloadLeaks([path.resolve(target)]);
    if (leaks.length) {
      failed = true;
      console.error(`FAIL ${target}: ${leaks.join("; ")}`);
    } else {
      console.log(`ok ${target}: ignores a checkout's bunfig.toml and .env`);
    }
  }
  if (failed) process.exit(1);
}
