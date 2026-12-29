/**
 * The bun a tree pins for its typecheck: `[bun]` in `.codecast/check.toml`
 * (checkConfig.ts), a version and the sha256 of its npm package per platform.
 * Two bun versions can give two verdicts on one tree (1.4.4 reports errors tsc
 * and 1.5.0 do not), and a machine's own bun is whatever its owner installed,
 * so cast fetches the pinned one into its own folder and never touches theirs.
 *
 * The checksums live in the tree, not in cast, so a tree moves to a newer bun
 * in one commit, whatever cast its machines run. The npm package is used, not
 * the GitHub zip, because a Linux host may have no unzip; both hold the same
 * binary. x64 takes the baseline build, which runs on every x64 processor.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "./proc.js";
import { codecastPath } from "./codecastDir.js";
import { CheckFailure } from "./checkOutcome.js";
import type { BunPin } from "./checkConfig.js";

/** This machine's key in `[bun.sha256]`, as bun names its packages. */
export const bunPlatform = (platform: string = process.platform, arch: string = process.arch): string =>
  `${platform}-${arch === "arm64" ? "aarch64" : arch === "x64" ? "x64-baseline" : arch}`;

export const bunPackageUrl = (version: string, platform: string): string =>
  `https://registry.npmjs.org/@oven/bun-${platform}/-/bun-${platform}-${version}.tgz`;

/** Where a pinned bun lives. The checksum is in the name, so what one tree pinned never answers for another's. */
export const pinnedBunPath = (version: string, sha256: string): string => codecastPath("bun", `${version}-${sha256.slice(0, 16)}`, "bun");

/** Run a command to its end; its exit code and the last line it wrote to stderr. */
function run(command: string, args: string[]): Promise<{ code: number; said: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (c) => { stderr += String(c); });
    child.on("error", (err) => resolve({ code: 127, said: err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, said: stderr.trim().split("\n").pop() ?? "" }));
  });
}

/** curl, as cast's own update uses: it streams to disk and works under launchd, where fetch is unreliable. */
async function download(url: string, dest: string): Promise<void> {
  const r = await run("curl", ["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--retry", "3", "--retry-connrefused", "--connect-timeout", "20", "--max-time", "600", "-o", dest, url]);
  if (r.code !== 0) throw new Error(r.said || `curl exited ${r.code}`);
}

const fetching = new Map<string, Promise<string>>();

/**
 * The pinned bun's path, fetched on its first use. Two processes that fetch it
 * at once each finish their own copy, and the rename lets either one stand.
 * Any failure is `no-bun` (exit 70, no verdict), never a verdict from another bun.
 */
export function pinnedBun(pin: BunPin, opts: { note?: (line: string) => void; platform?: string; download?: (url: string, dest: string) => Promise<void> } = {}): Promise<string> {
  const platform = opts.platform ?? bunPlatform();
  const sha256 = pin.sha256[platform];
  if (!sha256) return Promise.reject(new CheckFailure(`this tree checks with bun ${pin.version} and pins none for ${platform} ([bun.sha256] in .codecast/check.toml)`, "no-bun", { pinned: true }));
  const bin = pinnedBunPath(pin.version, sha256);
  if (fs.existsSync(bin)) return Promise.resolve(bin);
  const under = fetching.get(bin);
  if (under) return under;
  const fetched = (async () => {
    opts.note?.(`fetching bun ${pin.version}, which this tree checks with (once per machine; its own bun stays as it is)`);
    let work: string | undefined;
    try {
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      work = fs.mkdtempSync(path.join(path.dirname(bin), "fetch-"));
      const tgz = path.join(work, "bun.tgz");
      await (opts.download ?? download)(bunPackageUrl(pin.version, platform), tgz);
      const got = createHash("sha256").update(fs.readFileSync(tgz)).digest("hex");
      if (got !== sha256) throw new Error(`its sha256 is ${got}, not the pinned ${sha256}`);
      const untar = await run("tar", ["-xzf", tgz, "-C", work, "package/bin/bun"]);
      if (untar.code !== 0) throw new Error(`tar: ${untar.said || `exit ${untar.code}`}`);
      const fresh = path.join(work, "package/bin/bun");
      fs.chmodSync(fresh, 0o755);
      fs.renameSync(fresh, bin);
      return bin;
    } catch (err) {
      throw new CheckFailure(`could not fetch bun ${pin.version}, which this tree checks with: ${(err as Error).message}`, "no-bun", { pinned: true });
    } finally {
      if (work) fs.rmSync(work, { recursive: true, force: true });
    }
    // Off the promise, not in the finally above: a folder that cannot be made fails before the promise is in the map.
  })().finally(() => fetching.delete(bin));
  fetching.set(bin, fetched);
  return fetched;
}
