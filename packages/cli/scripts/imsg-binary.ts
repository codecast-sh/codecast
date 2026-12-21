/**
 * Where the release's imsg comes from (ct-105992, ct-106059).
 *
 * imsg is the one program the computer helper runs with the person's Full
 * Disk Access and Messages Automation grants. The release signs it apart from
 * the helper and publishes it to R2 (imsg-release.ts), and the helper spawns
 * the downloaded copy once its signature passes. imsg is a bun
 * `--compile` binary built from github.com/ashot/imsg. Three sources, first
 * match wins:
 *
 *   1. `IMSG_BINARY`: a binary somebody already built. A universal build must
 *      hold both slices.
 *   2. A checkout: `IMSG_SOURCE`, else `~/src/imsg`. Compiled here, per
 *      architecture, and joined with lipo.
 *   3. The pinned release on github.com/ashot/imsg, fetched with `gh` (the repo
 *      is private, so the runner's token must read it) and checked against the
 *      pinned sha256.
 *
 * Whatever the source, the binary must speak every method the CLI's vendored
 * client (`@platform/imsg`) can call; an older imsg answers "unknown method"
 * at runtime, so that is checked here instead.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BACKEND_METHODS } from "@platform/imsg/messages";

export const IMSG_BUNDLE_IDENTIFIER = "sh.codecast.imsg";

/**
 * The release a build without a checkout uses. Its sha256s are the ones its
 * SHA256SUMS lists. v0.2.0 predates `messageByGuid`, `reactionsAfter` and
 * `react`, which the vendored client calls, so the method check refuses it:
 * a build that reaches this source fails until a newer imsg release is cut
 * and pinned here.
 */
export const IMSG_RELEASE = {
  repo: "ashot/imsg",
  tag: "v0.2.0",
  sha256: {
    arm64: "55afb70575e4ee7a56c929ab83332961037be3ba57b0ef8a0efbe708d53ff53a",
    x64: "ddf720c5c43ea26d5d97cd7c2efdf489501638366098cfe738728d83081b4f3f",
  },
} as const;

export interface ImsgSource {
  binary: string;
  /** Where it came from, for the build log. */
  from: string;
}

export interface ResolveOptions {
  stage: string;
  /** Both slices (a release), or only this Mac's (a debug build). */
  universal: boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Overridable for tests. */
  exec?: (cmd: string, argv: string[], opts?: { cwd?: string }) => { status: number | null; stdout: string; stderr: string };
}

const defaultExec: NonNullable<ResolveOptions["exec"]> = (cmd, argv, opts) => {
  const r = spawnSync(cmd, argv, { encoding: "utf8", cwd: opts?.cwd, timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.error ? 1 : r.status, stdout: r.stdout ?? "", stderr: r.error ? r.error.message : (r.stderr ?? "") };
};

type Arch = "arm64" | "x64";
const hostArch = (): Arch => (process.arch === "arm64" ? "arm64" : "x64");
const lipoArch = (arch: Arch) => (arch === "arm64" ? "arm64" : "x86_64");

/** Methods of the vendored client the binary never names, so it cannot serve them. */
export function missingServiceMethods(binary: string, methods: readonly string[] = BACKEND_METHODS): string[] {
  const bytes = fs.readFileSync(binary);
  return methods.filter((name) => !bytes.includes(`"${name}"`));
}

function must(exec: NonNullable<ResolveOptions["exec"]>, cmd: string, argv: string[], what: string, opts?: { cwd?: string }): string {
  const r = exec(cmd, argv, opts);
  if (r.status !== 0) throw new Error(`${what} failed (${r.status}): ${(r.stderr || r.stdout).trim().slice(-2000)}`);
  return r.stdout;
}

function join(exec: NonNullable<ResolveOptions["exec"]>, slices: string[], output: string): string {
  if (slices.length === 1) {
    fs.copyFileSync(slices[0], output);
  } else {
    must(exec, "/usr/bin/lipo", ["-create", ...slices, "-output", output], "lipo -create imsg");
  }
  fs.chmodSync(output, 0o755);
  return output;
}

function sliceArchs(exec: NonNullable<ResolveOptions["exec"]>, binary: string): string[] {
  return must(exec, "/usr/bin/lipo", ["-archs", binary], `lipo -archs ${binary}`).trim().split(/\s+/);
}

function looksLikeImsgCheckout(dir: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "imsg" && fs.existsSync(path.join(dir, "src/cli/main.ts"));
  } catch {
    return false;
  }
}

function buildFromCheckout(dir: string, opts: Required<Pick<ResolveOptions, "stage" | "universal">> & { exec: NonNullable<ResolveOptions["exec"]> }): string {
  if (!fs.existsSync(path.join(dir, "node_modules"))) must(opts.exec, "bun", ["install", "--frozen-lockfile"], `bun install in ${dir}`, { cwd: dir });
  const archs: Arch[] = opts.universal ? ["arm64", "x64"] : [hostArch()];
  const slices = archs.map((arch) => {
    const out = path.join(opts.stage, `imsg-${arch}`);
    must(opts.exec, "bun", ["build", "--compile", "--minify", `--target=bun-darwin-${arch}`, "--outfile", out, "src/cli/main.ts"], `bun build imsg for ${arch}`, { cwd: dir });
    return out;
  });
  return join(opts.exec, slices, path.join(opts.stage, "imsg"));
}

function fetchRelease(opts: Required<Pick<ResolveOptions, "stage" | "universal">> & { exec: NonNullable<ResolveOptions["exec"]> }): string {
  const archs: Arch[] = opts.universal ? ["arm64", "x64"] : [hostArch()];
  const slices = archs.map((arch) => {
    const dir = path.join(opts.stage, `imsg-release-${arch}`);
    fs.mkdirSync(dir, { recursive: true });
    const asset = `imsg-darwin-${arch}.tar.gz`;
    must(opts.exec, "gh", ["release", "download", IMSG_RELEASE.tag, "-R", IMSG_RELEASE.repo, "-p", asset, "-D", dir, "--clobber"], `gh release download ${IMSG_RELEASE.repo}@${IMSG_RELEASE.tag} ${asset}`);
    const file = path.join(dir, asset);
    const sum = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (sum !== IMSG_RELEASE.sha256[arch]) throw new Error(`${asset} from ${IMSG_RELEASE.tag} has sha256 ${sum}, pinned ${IMSG_RELEASE.sha256[arch]}`);
    must(opts.exec, "/usr/bin/tar", ["-xzf", file, "-C", dir, "imsg"], `unpack ${asset}`);
    return path.join(dir, "imsg");
  });
  return join(opts.exec, slices, path.join(opts.stage, "imsg"));
}

/**
 * Find or build imsg. Throws with every source's reason when none works;
 * the caller decides whether a build without imsg is acceptable.
 */
export function resolveImsgBinary(opts: ResolveOptions): ImsgSource {
  const env = opts.env ?? process.env;
  const exec = opts.exec ?? defaultExec;
  const home = opts.home ?? os.homedir();
  fs.mkdirSync(opts.stage, { recursive: true });
  const base = { stage: opts.stage, universal: opts.universal, exec };
  const tried: string[] = [];
  let found: ImsgSource | null = null;

  if (env.IMSG_BINARY) {
    if (!fs.existsSync(env.IMSG_BINARY)) throw new Error(`IMSG_BINARY=${env.IMSG_BINARY} does not exist`);
    found = { binary: env.IMSG_BINARY, from: `IMSG_BINARY (${env.IMSG_BINARY})` };
  } else {
    const checkout = env.IMSG_SOURCE || path.join(home, "src/imsg");
    if (looksLikeImsgCheckout(checkout)) {
      found = { binary: buildFromCheckout(checkout, base), from: `built from ${checkout}` };
    } else {
      tried.push(`no imsg checkout at ${checkout} (set IMSG_SOURCE)`);
      try {
        found = { binary: fetchRelease(base), from: `${IMSG_RELEASE.repo} release ${IMSG_RELEASE.tag}` };
      } catch (error) {
        tried.push((error as Error).message);
      }
    }
  }
  if (!found) throw new Error(`no imsg to build:\n  - ${tried.join("\n  - ")}\nSet IMSG_BINARY to a built imsg, or IMSG_SOURCE to a checkout of github.com/ashot/imsg.`);

  if (opts.universal) {
    const archs = sliceArchs(exec, found.binary);
    const lacking = ["arm64", "x86_64"].filter((a) => !archs.includes(a));
    if (lacking.length) throw new Error(`imsg from ${found.from} lacks ${lacking.join(" and ")}; a release imsg is universal`);
  } else if (!sliceArchs(exec, found.binary).includes(lipoArch(hostArch()))) {
    throw new Error(`imsg from ${found.from} cannot run on this ${process.arch} Mac`);
  }
  const missing = missingServiceMethods(found.binary);
  if (missing.length) {
    throw new Error(`imsg from ${found.from} cannot serve ${missing.join(", ")}, which the CLI's @platform/imsg client calls. Use a newer imsg (and pin its release in scripts/imsg-binary.ts).`);
  }
  return found;
}
