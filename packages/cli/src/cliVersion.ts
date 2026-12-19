// The running CLI's version. A leaf so a module that only stamps the version,
// like the harness ledger the workers write through, does not load update.ts:
// that module builds the self updater when it is imported.
//
// A release's version lives on its tag alone; main's package.json is never
// bumped. A compiled release (or a bundle) carries the version its build wrote
// into package.json. A run from source reports the newest release tag its
// checkout holds, or package.json's when that is higher: the releases cut
// before tags moved onto main (to 1.1.535) are tagged on bump commits off
// main, so main's newest reachable tag is older than its package.json.

import path from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json";
import { spawnSync } from "./proc.js";

/** Whether this is the source tree (`bun src/...`), not a compiled binary or a bundle. */
export const RUNS_FROM_SOURCE = /[\\/]src[\\/]cliVersion\.ts$/.test(fileURLToPath(import.meta.url));

/** The newest v* release tag the checkout at `dir` holds, without its v, or null. */
export function newestReleaseTag(dir: string): string | null {
  const r = spawnSync("git", ["-C", dir, "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"], { encoding: "utf-8", timeout: 5_000 });
  const tag = r.status === 0 ? String(r.stdout).trim().replace(/^v/, "") : "";
  return /^\d+\.\d+\.\d+$/.test(tag) ? tag : null;
}

/** The release the checkout at `dir` is at: the higher of its newest release tag and its package.json version. */
export function checkoutVersion(dir: string, packageVersion: string): string {
  const tag = newestReleaseTag(dir);
  if (!tag) return packageVersion;
  const a = tag.split(".").map(Number);
  const b = packageVersion.split(".").map(Number);
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i]! > (b[i] ?? 0) ? tag : packageVersion;
}

let sourceVersion: string | undefined;

export function getVersion(): string {
  if (!RUNS_FROM_SOURCE) return pkg.version;
  return (sourceVersion ??= checkoutVersion(path.dirname(fileURLToPath(import.meta.url)), pkg.version));
}
