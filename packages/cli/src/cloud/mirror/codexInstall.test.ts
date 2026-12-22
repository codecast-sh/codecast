import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readStamp, type MirrorStamp } from "./apply";
import { apply, bundleOf, home, read, useHostHome, write } from "./apply.testkit";
import { sha256, type BundleInput } from "./bundle";

// Codex installs itself under ~/.codex/packages, one build per platform with
// `current` a link to the release in use. A Mac's copy arrived on Linux hosts
// without its native binary, and a host with an install of its own refused
// every push (ct-116383).

useHostHome();

const RELEASE = ".codex/packages/standalone/releases/0.179.0-x86_64-unknown-linux-musl";
const CURRENT = ".codex/packages/standalone/current";
const entry = (path: string, text = "from the Mac"): BundleInput => ({ path, kind: "verbatim", mode: "0600", bytes: Buffer.from(text) });
const prompt = entry(".codex/prompts/mine.md", "prompt");
const macCodex = [
  entry(`${CURRENT}/codex-package.json`),
  entry(".codex/packages/standalone/auto-update-version"),
  entry(".codex/app-server-daemon/settings.json"),
];
/** What a laptop on an older cast still sends, beside a file that should arrive. */
const olderLaptop = [...macCodex, prompt];

/** The stamp an older receiver left after writing `files`: each one the mirror's own. */
async function olderStamp(files: BundleInput[]): Promise<MirrorStamp> {
  await apply(await bundleOf([prompt]));
  const stamp = readStamp(home)!;
  for (const file of files) {
    write(file.path, file.bytes);
    const sha = sha256(file.bytes);
    stamp.files[file.path] = { sha, written: sha, kind: file.kind, mode: file.mode };
  }
  return stamp;
}

function installLinuxCodex(): void {
  write(`${RELEASE}/codex-package.json`, "linux");
  write(`${RELEASE}/bin/codex`, "linux binary", 0o755);
  write(".codex/packages/standalone/version-store", "0.179.0");
  write(".codex/app-server-daemon/settings.json", "host");
  fs.rmSync(path.join(home, CURRENT), { recursive: true, force: true });
  fs.symlinkSync(path.join(home, RELEASE), path.join(home, CURRENT));
  fs.rmSync(path.join(home, ".codex/packages/standalone/auto-update-version"), { force: true });
  fs.symlinkSync("version-store", path.join(home, ".codex/packages/standalone/auto-update-version"));
}

function expectLinuxCodexUntouched(): void {
  expect(fs.readlinkSync(path.join(home, CURRENT))).toBe(path.join(home, RELEASE));
  expect(read(`${CURRENT}/bin/codex`)).toBe("linux binary");
  expect(read(`${CURRENT}/codex-package.json`)).toBe("linux");
  expect(read(".codex/packages/standalone/auto-update-version")).toBe("0.179.0");
  expect(read(".codex/app-server-daemon/settings.json")).toBe("host");
  expect(Object.keys(readStamp(home)!.files)).toEqual([prompt.path]);
}

test("a push from an older laptop leaves the host's own Codex install alone and lands everything else", async () => {
  installLinuxCodex();
  const result = await apply(await bundleOf(olderLaptop));
  expect(result.errors).toEqual([]);
  expect(result.host_edited).toEqual([]);
  expect(result.applied).toEqual([prompt.path]);
  expect(readStamp(home)!.complete).toBe(true);
  expectLinuxCodexUntouched();
});

for (const [laptop, next] of [["an older", olderLaptop], ["an updated", [prompt]]] as Array<[string, BundleInput[]]>) {
  test(`a host whose last mirror wrote the Mac's Codex keeps the install that replaced it, on a push from ${laptop} laptop`, async () => {
    const stamp = await olderStamp(macCodex);
    installLinuxCodex();
    const result = await apply(await bundleOf(next), { previousStamp: stamp });
    expect(result.errors).toEqual([]);
    expect(result.host_edited).toEqual([]);
    expect(result.pruned).toEqual([]);
    expectLinuxCodexUntouched();
  });
}

test("agent runtime files an earlier mirror wrote leave its ownership and stay on the host, updated since or not", async () => {
  const kept = [".codex/packages/standalone/auto-update-version", ".codex/app-server-daemon/settings.json", ".codex/skills/.system/a/SKILL.md", ".claude/skills/synced/id/manifest.json", ".claude/plugins/cache/org/a/v1/.orphaned_at"];
  for (const now of ["from the Mac", "runtime update"]) {
    const stamp = await olderStamp(kept.map((file) => entry(file)));
    for (const file of kept) write(file, now);
    const result = await apply(await bundleOf([prompt]), { previousStamp: stamp });
    expect(result.errors).toEqual([]);
    expect(result.host_edited).toEqual([]);
    expect(result.pruned).toEqual([]);
    for (const file of kept) expect(read(file)).toBe(now);
    expect(Object.keys(readStamp(home)!.files)).toEqual([prompt.path]);
  }
});
