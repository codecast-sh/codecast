/**
 * The signed imsg a CLI release publishes beside itself (ct-106059).
 *
 * imsg is about 189 MB, so neither the CLI nor the cast computer helper
 * carries it. The release builds it once, signs it, uploads it to R2 at a
 * content-addressed key (`imsg/<sha256>/imsg`), and bakes that sha256 into
 * every CLI binary as `CODECAST_IMSG_PIN` (build-with-native.ts). `cast imsg
 * enable` downloads it later and refuses any bytes whose hash differs, so
 * whoever can write to R2 still cannot swap the binary.
 *
 *   build <outDir>   resolve imsg universal (imsg-binary.ts), sign it, and write
 *                    <outDir>/imsg plus <outDir>/imsg.json {version, sha256, size};
 *                    the signing machine keeps what it signed and reuses it for
 *                    the same recipe (imsgRecipeKey), so the hash, and the
 *                    upload, stay the same until the source or recipe changes
 *   verify <outDir> [--identity <authority> --team <id> | --allow-adhoc]
 *                    prove the signed file is the one imsg.json names
 *
 * The signature carries the hardened runtime and identifier sh.codecast.imsg,
 * so the helper can check the designated requirement before it spawns imsg.
 * bun's JSC needs to JIT, hence the two entitlements.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codesignArgs } from "./build-with-native.js";
import { IMSG_BUNDLE_IDENTIFIER, IMSG_RELEASE, missingServiceMethods, resolveImsgBinary, type ResolveOptions } from "./imsg-binary.js";

export const IMSG_FILE = "imsg";
export const IMSG_RECORD_FILE = "imsg.json";
/** Signed imsgs the signing machine keeps for reuse (reuseImsgRelease), newest first. */
const IMSG_CACHE_KEEP = 3;

export interface ImsgRecord {
  version: string;
  sha256: string;
  size: number;
}

export function imsgEntitlements(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
</dict>
</plist>
`;
}

const sha256File = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function run(command: string, argv: string[]): string {
  const result = spawnSync(command, argv, { encoding: "utf8", timeout: 300_000 });
  if (result.error) throw result.error;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) throw new Error(`${command} ${argv.join(" ")} failed (${result.status ?? result.signal})\n${output}`);
  return output;
}

/** Same rule as build-with-native.ts signIdentity(): ad hoc when skipped or unset. */
const signIdentity = (env: NodeJS.ProcessEnv) => (env.CODECAST_SKIP_SIGN === "1" ? undefined : env.CODECAST_SIGN_IDENTITY || undefined);

/**
 * What to call this imsg. `IMSG_VERSION` wins; a checkout gives its package
 * version plus commit (the version field lags the methods it serves); the
 * pinned release gives its tag; a bare IMSG_BINARY says so.
 */
export function imsgSourceVersion(env: NodeJS.ProcessEnv, home: string, from: string): string {
  if (env.IMSG_VERSION) return env.IMSG_VERSION;
  if (env.IMSG_BINARY) return "binary";
  if (from.startsWith(IMSG_RELEASE.repo)) return IMSG_RELEASE.tag;
  const checkout = env.IMSG_SOURCE || path.join(home, "src/imsg");
  let version = "unknown";
  try {
    version = JSON.parse(fs.readFileSync(path.join(checkout, "package.json"), "utf8")).version ?? version;
  } catch {}
  const head = spawnSync("git", ["-C", checkout, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" });
  return head.status === 0 && head.stdout.trim() ? `${version}+${head.stdout.trim()}` : version;
}

export interface BuildOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exec?: ResolveOptions["exec"];
  /** Runs codesign with this argv; overridable for tests. */
  sign?: (argv: string[]) => void;
  /** Proves a reused imsg is this release's (verifyImsgRelease); overridable for tests without the certificate. */
  verify?: (outDir: string, expect: VerifyExpectations) => ImsgRecord;
  /** Where this machine keeps signed imsgs for reuse; a test gives its own. Default imsgCacheDir(). */
  cacheDir?: string | null;
}

/**
 * The commit of the IMSG_SOURCE checkout a release builds from, or null when it builds from anything
 * else, a checkout with uncommitted changes included: its bytes are not that commit's, so they are
 * neither reused nor kept.
 */
export function imsgSourceCommit(env: NodeJS.ProcessEnv): string | null {
  if (!env.IMSG_SOURCE || env.IMSG_BINARY || env.IMSG_VERSION) return null;
  const head = spawnSync("git", ["-C", env.IMSG_SOURCE, "rev-parse", "HEAD"], { encoding: "utf8" });
  const commit = head.stdout?.trim() ?? "";
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(commit)) return null;
  const status = spawnSync("git", ["-C", env.IMSG_SOURCE, "status", "--porcelain"], { encoding: "utf8" });
  return status.status === 0 && status.stdout.trim() === "" ? commit : null;
}

/**
 * Where the signing machine keeps the imsgs it signed: CODECAST_IMSG_CACHE, else the macOS per-user
 * cache directory, which a release job's throwaway HOME does not move. Only this machine writes
 * there, so nothing that cannot already sign can choose the bytes a release pins.
 */
export function imsgCacheDir(env: NodeJS.ProcessEnv): string | null {
  if (env.CODECAST_IMSG_CACHE) return env.CODECAST_IMSG_CACHE;
  if (process.platform !== "darwin") return null;
  const dir = spawnSync("getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8" }).stdout?.trim();
  return dir ? path.join(dir, "codecast-imsg-release") : null;
}

/**
 * Everything the signed bytes depend on: the imsg source commit, the signing identity, the bun that
 * compiles it, and this repo's recipe (the build in imsg-binary.ts, the entitlements and signing
 * here and in build-with-native.ts). A change to any of them builds and signs afresh.
 */
export function imsgRecipeKey(commit: string, identity: string): string {
  const hash = createHash("sha256").update(JSON.stringify([commit, identity, Bun.version]));
  for (const file of ["imsg-binary.ts", "imsg-release.ts", "build-with-native.ts"]) hash.update(fs.readFileSync(path.join(import.meta.dir, file)));
  return hash.digest("hex");
}

/**
 * Take the imsg this machine signed for the same recipe (imsgRecipeKey) on an earlier release.
 * Signing stamps a fresh signature, so rebuilding the same source gave a new sha256 every cut: a
 * 188 MB upload (85s on the release Mac) and a new R2 object per release. A reused one keeps its
 * sha256, so imsg-upload.sh finds it in R2 already and uploads nothing. Any miss or mismatch leaves
 * nothing behind and returns null, and the caller builds.
 */
export function reuseImsgRelease(outDir: string, entry: string, identity: string, opts: BuildOptions = {}): ImsgRecord | null {
  const target = path.join(outDir, IMSG_FILE);
  const recordFile = path.join(outDir, IMSG_RECORD_FILE);
  if (!fs.existsSync(path.join(entry, IMSG_FILE)) || !fs.existsSync(path.join(entry, IMSG_RECORD_FILE))) return null;
  try {
    fs.copyFileSync(path.join(entry, IMSG_FILE), target);
    fs.chmodSync(target, 0o755);
    fs.copyFileSync(path.join(entry, IMSG_RECORD_FILE), recordFile);
    const verified = (opts.verify ?? verifyImsgRelease)(outDir, { identity });
    fs.utimesSync(entry, new Date(), new Date());
    console.error(`imsg ${verified.version}: reused the one this machine signed for the same recipe (sha256 ${verified.sha256})`);
    return { version: verified.version, sha256: verified.sha256, size: verified.size };
  } catch (error) {
    console.error(`imsg: could not reuse ${entry}, building it: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    for (const file of [target, recordFile]) fs.rmSync(file, { force: true });
    fs.rmSync(entry, { recursive: true, force: true });
    return null;
  }
}

/** Keep a freshly signed imsg for the next release of the same recipe, and only the newest few. */
export function keepImsgRelease(outDir: string, cacheDir: string, entry: string): void {
  try {
    const staging = `${entry}.${process.pid}.tmp`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    for (const file of [IMSG_FILE, IMSG_RECORD_FILE]) fs.copyFileSync(path.join(outDir, file), path.join(staging, file));
    fs.rmSync(entry, { recursive: true, force: true });
    fs.renameSync(staging, entry);
    const entries = fs.readdirSync(cacheDir).filter((name) => /^[0-9a-f]{64}$/.test(name)).map((name) => path.join(cacheDir, name));
    entries.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const old of entries.slice(IMSG_CACHE_KEEP)) fs.rmSync(old, { recursive: true, force: true });
  } catch (error) {
    console.error(`imsg: could not keep it for reuse: ${error instanceof Error ? error.message : error}`);
  }
}

/** Resolve, sign and record imsg into `outDir`. */
export function buildImsgRelease(outDir: string, opts: BuildOptions = {}): ImsgRecord {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const sign = opts.sign ?? ((argv: string[]) => void run("/usr/bin/codesign", argv));
  fs.mkdirSync(outDir, { recursive: true });
  const commit = imsgSourceCommit(env);
  const identity = signIdentity(env);
  const cacheDir = opts.cacheDir === undefined ? imsgCacheDir(env) : opts.cacheDir;
  const entry = commit && identity && cacheDir ? path.join(cacheDir, imsgRecipeKey(commit, identity)) : null;
  const reused = entry && identity ? reuseImsgRelease(outDir, entry, identity, opts) : null;
  if (reused) return reused;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cast-imsg-release-"));
  try {
    const found = resolveImsgBinary({ stage: path.join(stage, "resolve"), universal: true, env, home, exec: opts.exec });
    const target = path.join(outDir, IMSG_FILE);
    fs.rmSync(target, { force: true });
    fs.copyFileSync(found.binary, target);
    fs.chmodSync(target, 0o755);
    const entitlements = path.join(stage, "imsg.entitlements");
    fs.writeFileSync(entitlements, imsgEntitlements());
    sign(codesignArgs({ identity: signIdentity(env), identifier: IMSG_BUNDLE_IDENTIFIER, runtime: true, entitlements, target }));
    const record: ImsgRecord = { version: imsgSourceVersion(env, home, found.from), sha256: sha256File(target), size: fs.statSync(target).size };
    fs.writeFileSync(path.join(outDir, IMSG_RECORD_FILE), `${JSON.stringify(record)}\n`);
    console.error(`imsg ${record.version} from ${found.from}: ${record.size} bytes, sha256 ${record.sha256}`);
    if (entry && cacheDir) keepImsgRelease(outDir, cacheDir, entry);
    return record;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export interface VerifyExpectations {
  /** `Authority=` on the signature, e.g. the Developer ID certificate. */
  identity?: string;
  /** `TeamIdentifier=` on the signature. */
  team?: string;
  /** Accept an ad hoc signature (a CODECAST_SKIP_SIGN=1 build only). */
  allowAdhoc?: boolean;
}

/** Prove `<outDir>/imsg` is signed as a release imsg and is the file imsg.json names. */
export function verifyImsgRelease(outDir: string, expect: VerifyExpectations = {}): ImsgRecord & { authority: string } {
  const file = path.join(outDir, IMSG_FILE);
  const recordFile = path.join(outDir, IMSG_RECORD_FILE);
  if (!fs.existsSync(file) || !fs.existsSync(recordFile)) throw new Error(`${outDir} lacks ${IMSG_FILE} or ${IMSG_RECORD_FILE}; run \`imsg-release.ts build\` first`);
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8")) as ImsgRecord;
  if (typeof record.version !== "string" || !/^[0-9a-f]{64}$/.test(record.sha256 ?? "") || !Number.isInteger(record.size)) {
    throw new Error(`${recordFile} is malformed: ${JSON.stringify(record)}`);
  }

  const sha256 = sha256File(file);
  if (sha256 !== record.sha256) throw new Error(`imsg has sha256 ${sha256}, imsg.json names ${record.sha256}`);
  const size = fs.statSync(file).size;
  if (size !== record.size) throw new Error(`imsg is ${size} bytes, imsg.json names ${record.size}`);

  run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", file]);
  const info = run("/usr/bin/codesign", ["-dvv", file]);
  const lines = info.split("\n");
  const field = (name: string) => lines.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1).trim() ?? "";
  if (field("Identifier") !== IMSG_BUNDLE_IDENTIFIER) throw new Error(`imsg signing identifier is ${field("Identifier") || "missing"}, expected ${IMSG_BUNDLE_IDENTIFIER}`);
  const flags = lines.find((line) => line.startsWith("CodeDirectory "))?.match(/flags=0x[0-9a-f]+\(([^)]*)\)/)?.[1] ?? "";
  if (!flags.split(",").includes("runtime")) throw new Error(`imsg is signed without the hardened runtime (flags: ${flags || "none"})`);
  const adhoc = field("Signature") === "adhoc";
  if (adhoc && !expect.allowAdhoc) throw new Error("imsg is ad hoc signed; a release imsg must carry the Developer ID certificate, or the helper's designated-requirement check refuses it");
  const authority = adhoc ? "ad-hoc" : field("Authority");
  if (expect.identity && authority !== expect.identity) throw new Error(`imsg is signed by ${authority || "nobody"}, expected ${expect.identity}`);
  if (expect.team && field("TeamIdentifier") !== expect.team) throw new Error(`imsg team is ${field("TeamIdentifier") || "none"}, expected ${expect.team}`);

  const entitlements = run("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", file]);
  for (const key of ["com.apple.security.cs.allow-jit", "com.apple.security.cs.allow-unsigned-executable-memory"]) {
    if (!entitlements.includes(key)) throw new Error(`imsg lacks the ${key} entitlement, so bun cannot JIT under the hardened runtime`);
  }

  const missing = missingServiceMethods(file);
  if (missing.length) throw new Error(`imsg cannot serve ${missing.join(", ")}, which the CLI's @platform/imsg client calls`);
  return { ...record, authority };
}

if (import.meta.main) {
  const [command, target, ...rest] = process.argv.slice(2);
  const flag = (name: string) => {
    const index = rest.indexOf(`--${name}`);
    return index === -1 ? undefined : rest[index + 1];
  };
  if (command === "build") {
    if (!target) throw new Error("usage: imsg-release.ts build <outDir>");
    buildImsgRelease(target);
  } else if (command === "verify") {
    if (!target) throw new Error("usage: imsg-release.ts verify <outDir> [--identity <authority> --team <id> | --allow-adhoc]");
    const record = verifyImsgRelease(target, { identity: flag("identity"), team: flag("team"), allowAdhoc: rest.includes("--allow-adhoc") });
    console.log(`imsg ${record.version}: sha256 ${record.sha256}, ${record.size} bytes, ${record.authority}`);
  } else {
    throw new Error(`unknown command ${JSON.stringify(command ?? "")}; expected build or verify`);
  }
}
