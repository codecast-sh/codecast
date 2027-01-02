#!/usr/bin/env bun
// The darwin binaries' trip from the signing Mac to finalize. The Mac's uplink sets that upload's time (about 64s for
// the pair as plain zstd), and consecutive releases differ in under 2% of their bytes, so a binary is staged as a
// `zstd --patch-from` delta against the published one whenever the Mac still holds it (ct-116620).
//
//   bun staging-delta.ts pack <binary> [<binary> ...]   write <binary>.zst beside each, and keep the binary as a base
//   bun staging-delta.ts unpack <staged.zst> <out>      rebuild the binary
//
// A delta starts with a zstd skippable frame naming its base's immutable URL, so it stays one staging object. Anything
// that stops a delta (no kept base, no zstd, no manifest) stages the whole binary. Finalize checks the rebuilt bytes
// against the builder's manifest either way.

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { basename, join } from "node:path";

const PUBLIC = process.env.CODECAST_PUBLIC_URL || "https://dl.codecast.sh";
const SKIPPABLE = 0x184d2a50;
// Per binary. Using a base refreshes it, so the published one outlasts any run of cuts that never publish.
const KEPT_PER_BINARY = 3;

function baseDir(): string {
  if (process.env.CODECAST_DARWIN_BASE_DIR) return process.env.CODECAST_DARWIN_BASE_DIR;
  const cache = Bun.spawnSync(["getconf", "DARWIN_USER_CACHE_DIR"]).stdout.toString().trim();
  if (!cache) throw new Error("no darwin user cache directory");
  return join(cache, "codecast-darwin-base");
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

function zstd(args: string[]) {
  const run = Bun.spawnSync(["zstd", "-q", "-f", ...args]);
  if (run.exitCode !== 0) throw new Error(`zstd ${args.join(" ")}: ${run.stderr.toString().trim()}`);
}

function touch(path: string) {
  const now = new Date();
  utimesSync(path, now, now);
}

async function delta(file: string, out: string, published: any): Promise<string> {
  const entry = published?.binaries?.[basename(file).replace(/^codecast-/, "")];
  if (!entry?.url || !/^[0-9a-f]{64}$/.test(entry.sha256)) throw new Error("latest.json names no base");
  const base = join(baseDir(), `${basename(file)}-${entry.sha256}`);
  if (!existsSync(base)) throw new Error("the published binary is not kept here");
  if (sha256(await Bun.file(base).bytes()) !== entry.sha256) throw new Error("the kept base is damaged");
  touch(base);
  const patch = `${out}.patch`;
  try {
    zstd(["-9", "--long=28", `--patch-from=${base}`, file, "-o", patch]);
    const name = Buffer.from(JSON.stringify({ base: entry.url, sha256: entry.sha256 }));
    const head = Buffer.alloc(8);
    head.writeUInt32LE(SKIPPABLE, 0);
    head.writeUInt32LE(name.length, 4);
    await Bun.write(out, Buffer.concat([head, name, await Bun.file(patch).bytes()]));
  } finally {
    rmSync(patch, { force: true });
  }
  return `delta against ${entry.url}`;
}

async function keep(file: string) {
  const dir = baseDir();
  mkdirSync(dir, { recursive: true });
  const kept = join(dir, `${basename(file)}-${sha256(await Bun.file(file).bytes())}`);
  copyFileSync(file, kept);
  touch(kept);
  readdirSync(dir)
    .filter((f) => f.startsWith(`${basename(file)}-`))
    .map((f) => join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    .slice(KEPT_PER_BINARY)
    .forEach((f) => rmSync(f, { force: true }));
}

async function pack(files: string[]) {
  const published = await fetch(`${PUBLIC}/latest.json`, { headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(10_000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  await Promise.all(files.map(async (file) => {
    const out = `${file}.zst`;
    const started = Date.now();
    let how: string;
    try {
      how = await delta(file, out, published);
    } catch (error) {
      await Bun.write(out, await Bun.zstdCompress(await Bun.file(file).bytes(), { level: 9 }));
      how = `whole, ${(error as Error).message}`;
    }
    console.log(`packed ${basename(out)} (${Bun.file(out).size} bytes from ${Bun.file(file).size} in ${((Date.now() - started) / 1000).toFixed(1)}s: ${how})`);
    await keep(file).catch((error) => console.log(`could not keep ${basename(file)} as a base: ${(error as Error).message}`));
  }));
}

async function unpack(staged: string, out: string) {
  const bytes = await Bun.file(staged).bytes();
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.length < 8 || view.readUInt32LE(0) !== SKIPPABLE) {
    await Bun.write(out, Bun.zstdDecompressSync(bytes));
    return;
  }
  const { base: url, sha256: expected } = JSON.parse(view.subarray(8, 8 + view.readUInt32LE(4)).toString());
  if (!String(url).startsWith(`${PUBLIC}/cli/releases/`)) throw new Error(`refusing a base outside the published releases: ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`could not fetch the base ${url}: HTTP ${response.status}`);
  const base = `${out}.base`;
  // zstd spends the patch reference on the first frame it meets, so the header comes off first.
  const patch = `${out}.patch`;
  try {
    const published = new Uint8Array(await response.arrayBuffer());
    if (sha256(published) !== expected) throw new Error(`the published base ${url} does not match its sha256`);
    await Bun.write(base, published);
    await Bun.write(patch, view.subarray(8 + view.readUInt32LE(4)));
    zstd(["-d", "--long=31", `--patch-from=${base}`, patch, "-o", out]);
    console.log(`rebuilt ${basename(out)} from ${url}`);
  } finally {
    rmSync(base, { force: true });
    rmSync(patch, { force: true });
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === "pack" && args.length > 0) await pack(args);
else if (command === "unpack" && args.length === 2) await unpack(args[0], args[1]);
else {
  console.error("usage: staging-delta.ts pack <binary> [<binary> ...] | unpack <staged.zst> <out>");
  process.exit(2);
}
