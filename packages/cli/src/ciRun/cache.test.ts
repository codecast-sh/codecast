// actions/cache on the runner, end to end on this machine (LocalExecutor, a directory store): a push saves, the next
// push restores by restore-key prefix (newest first), a pull request restores and never saves, and the combined
// action saves in its post step only when the key was not an exact hit.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCiConfig } from "@codecast/shared/contracts/ciConfig";
import { cachePaths, cacheVersion, DirStore, entryName, pickEntry } from "./cache.js";
import { LocalExecutor, sh } from "./executor.js";
import { Masker } from "./mask.js";
import { runCommit } from "./run.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "castci-cache-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const CI_YML = `
name: CI
on:
  push: { branches: [main] }
  pull_request: { branches: [main] }
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - id: r
        name: Restore
        uses: actions/cache/restore@v4
        with:
          path: \${{ runner.temp }}/info
          key: info-\${{ github.sha }}-\${{ github.event_name }}
          restore-keys: |
            nothing-
            info-
      - name: Use
        run: |
          echo "hit=\${{ steps.r.outputs.cache-hit }} matched=\${{ steps.r.outputs.cache-matched-key }} ws=$GITHUB_WORKSPACE"
          cat "$RUNNER_TEMP/info/state" 2>/dev/null || echo "state=none"
          mkdir -p "$RUNNER_TEMP/info" && echo "state=$GITHUB_SHA" > "$RUNNER_TEMP/info/state"
      - name: Save
        uses: actions/cache/save@v4
        with:
          path: \${{ runner.temp }}/info
          key: info-\${{ github.sha }}-\${{ github.event_name }}
      - uses: actions/cache@v4
        with:
          path: work-cache
          key: combined-\${{ github.event_name }}
      - run: mkdir -p work-cache && date > work-cache/stamp
`;

function repo() {
  const dir = path.join(tmp, "repo");
  mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  const g = (...a: string[]) => {
    const r = sh("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
    if (r.code !== 0) throw new Error(r.err);
    return r.out;
  };
  g("init", "-q", "-b", "main");
  writeFileSync(path.join(dir, ".github", "workflows", "ci.yml"), CI_YML);
  g("add", ".");
  g("commit", "-qm", "base");
  const base = g("rev-parse", "HEAD");
  writeFileSync(path.join(dir, "x"), "1\n");
  g("add", ".");
  g("commit", "-qm", "two");
  return { dir, base, head: g("rev-parse", "HEAD") };
}

const config = (vars?: Record<string, string>) => {
  const p = parseCiConfig({ repository: "o/fixture", ...(vars ? { vars } : {}) });
  if ("problems" in p) throw new Error(p.problems.join("; "));
  return p.config;
};

const store = path.join(tmp, "store");
let n = 0;
async function run(sha: string, event: "push" | "pull_request", r: ReturnType<typeof repo>, vars?: Record<string, string>) {
  const out = path.join(tmp, `out-${++n}`);
  const res = await runCommit({
    repository: "o/fixture", sha, event, ...(event === "pull_request" ? { base: r.base, headRef: "f" } : {}),
    source: path.join(r.dir, ".git"), out, id: `${sha.slice(0, 12)}-c${n}`, host: "h", lane: "linux", cache: `dir:${store}`,
    config: config(vars), secrets: {}, executor: new LocalExecutor(config(), path.join(tmp, "home")), masker: new Masker(),
  });
  if (!res.triggered) throw new Error(res.why);
  expect(res.verdict.conclusion).toBe("success");
  return readFileSync(path.join(out, "jobs", "build.log"), "utf-8");
}

describe("actions/cache against the host's store", () => {
  const r = repo();

  test("a cold push misses, saves both entries; the next push restores by prefix; a pull request reads only", async () => {
    const cold = await run(r.base, "push", r);
    expect(cold).toContain("Cache not found for input keys");
    expect(cold).toContain("state=none");
    expect(cold).toContain(`Cache saved with key: info-${r.base}-push`);
    expect(cold).toContain("Cache saved with key: combined-push");

    const warm = await run(r.head, "push", r);
    expect(warm).toContain(`Cache restored from key: info-${r.base}-push`);
    expect(warm).toContain(`hit=false matched=info-${r.base}-push`);
    expect(warm).toContain(`state=${r.base}`);
    // A runner's checkout sits at the same path on every run, as on GitHub (eslint's cache keys files by it).
    const ws = (log: string) => /ws=(\S+)/.exec(log)?.[1];
    expect(ws(warm)).toBeTruthy();
    expect(ws(warm)).toBe(ws(cold));
    // The combined action hit its key exactly: its post step saves nothing.
    expect(warm).toContain("Cache restored from key: combined-push");
    expect(warm.match(/Cache saved with key: combined-push/g)).toBeNull();

    const pr = await run(r.head, "pull_request", r);
    expect(pr).toContain("Cache restored from key: info-");
    expect(pr).toContain("A pull request run reads the cache and never writes it");
    expect(pr).not.toContain("Cache saved with key");

    // A pool whose ci.toml lets its landing runs save (its main takes their verdicts and runs no push CI on a landed
    // tip) saves from one, under the run's own key.
    const landing = await run(r.head, "pull_request", r, { CI_LANDING_SAVES_CACHE: "true" });
    expect(landing).not.toContain("never writes it");
    expect(landing).toMatch(/Cache saved with key: info-[0-9a-f]{40}-pull_request/);
    expect(landing).toContain("Cache saved with key: combined-pull_request");
  }, 60_000);
});

describe("the pieces", () => {
  const bases = { T: "/h/w/1/_temp", W: "/h/w/1/repo", H: "/h" };

  test("paths are taken relative to the most specific base, and refuse what would move between runs", () => {
    expect(cachePaths("/h/w/1/_temp/tsbuildinfo\nnode_modules/.cache\n~/.bun", bases)).toEqual([
      { base: "T", rel: "tsbuildinfo" }, { base: "W", rel: "node_modules/.cache" }, { base: "H", rel: ".bun" },
    ]);
    expect(cachePaths("/etc/x", bases)).toHaveProperty("problem");
    expect(cachePaths("dist/**", bases)).toHaveProperty("problem");
    // The same paths on another run's checkout are the same entry version.
    const other = { T: "/h/w/2/_temp", W: "/h/w/2/repo", H: "/h" };
    expect(cacheVersion(cachePaths("/h/w/2/_temp/x", other) as any, "linux")).toBe(cacheVersion(cachePaths("/h/w/1/_temp/x", bases) as any, "linux"));
  });

  test("the exact key first, then each restore key's newest entry in turn", () => {
    const e = (key: string, t: number) => ({ name: entryName("o/r", "v", key), lastModified: t, size: 1 });
    const entries = [e("ts-all-a", 1), e("ts-all-b", 3), e("ts-web-c", 5)];
    expect(pickEntry(entries, "ts-web-x", ["ts-all-", "ts-web-"])).toMatchObject({ key: "ts-all-b", exact: false });
    expect(pickEntry(entries, "ts-all-a", ["ts-"])).toMatchObject({ key: "ts-all-a", exact: true });
    expect(pickEntry(entries, "none", ["zz-"])).toBeNull();
  });

  test("a directory store lists by prefix and prunes week-old entries on save", async () => {
    const root = path.join(tmp, "dirstore");
    const s = new DirStore(root);
    const f = path.join(tmp, "blob");
    writeFileSync(f, "x");
    await s.put("o/r/v/old.tar.zst", f);
    const old = (Date.now() - 8 * 86_400_000) / 1000;
    utimesSync(path.join(root, "o/r/v/old.tar.zst"), old, old);
    await s.put("o/r/v/new.tar.zst", f);
    expect((await s.list("o/r/v/")).map((x) => x.name)).toEqual(["o/r/v/new.tar.zst"]);
  });
});
