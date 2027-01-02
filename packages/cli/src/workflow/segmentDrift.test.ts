// A segment runs as the workspace published it, whatever the checkout's file says (segmentDrift.ts): `cast flow
// publish` and `cast flow save` name the stations a published copy does not share with the file the checkout
// composes, say when that copy does not parse on its own, and name the library flows that keep an older pin of a
// segment just published. The fixtures keep their flows beside their code, as some repos do: onefix composes
// `land`, whose stations live in ops/line/land.cast, and .codecast/flows/land.cast only extends that file.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PushedPoolRow } from "./flowPool.js";
import { pinnedSegment, segmentDrift, segmentDriftWords, staleComposers } from "./segmentDrift.js";
import { registerFlowVersionCommands } from "../flowVersionsCommand.js";

const tmp: string[] = [];
const mkdtemp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "segdrift-"))); tmp.push(d); return d; };
const savedCache = process.env.CODECAST_FLOWS_CACHE;
beforeEach(() => { process.env.CODECAST_FLOWS_CACHE = mkdtemp(); });
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  if (savedCache === undefined) delete process.env.CODECAST_FLOWS_CACHE;
  else process.env.CODECAST_FLOWS_CACHE = savedCache;
});

const land = (merge: string) => `digraph land {
  graph [kind="segment", label="Land", takes="branch"]
  start [shape=Mdiamond]
  merge [label="Merge", script="${merge}"]
  approved [label="Approved", script="cp a b"]
  exit [shape=Msquare]
  start -> merge -> approved -> exit
}
`;
const NOW = land("bun line.ts merge --patch-id");
const NOV22 = land("bun line.ts merge");
const STUB = `digraph land {\n  graph [extends="../../ops/line/land.cast"]\n}\n`;
const onefix = (segment = "land") => `digraph onefix {
  graph [kind="line", label="Onefix", takes="task,branch"]
  start [shape=Mdiamond]
  build [label="Build", prompt="Fix it."]
  land [flow="${segment}"]
  exit [shape=Msquare]
  start -> build -> land -> exit
}
`;

/** A checkout that keeps its flows beside its code: onefix and land under ops/line, and the stub that names land for the repo. */
function checkout(): string {
  const root = mkdtemp();
  fs.mkdirSync(path.join(root, "ops/line"), { recursive: true });
  fs.mkdirSync(path.join(root, ".codecast/flows"), { recursive: true });
  fs.writeFileSync(path.join(root, "ops/line/onefix.cast"), onefix());
  fs.writeFileSync(path.join(root, "ops/line/land.cast"), NOW);
  fs.writeFileSync(path.join(root, ".codecast/flows/land.cast"), STUB);
  spawnSync("git", ["init", "-q", root]);
  return root;
}

const row = (over: Partial<PushedPoolRow> = {}): PushedPoolRow => ({
  _id: "k57land", slug: "land", name: "land", source: NOV22, workspace: "team:t1", by: "Ana Lopez", mine: true,
  updated_at: Date.parse("2026-11-23T03:33:17Z"), runs_from: null,
  nodes: [{ id: "start" }, { id: "merge" }, { id: "approved" }, { id: "exit" }],
  origin: { file: "ops/line/land.cast", files: [] },
  ...over,
});
const libraryOnefix = (over: Partial<PushedPoolRow> = {}) => row({ _id: "k57onefix", slug: "onefix", name: "onefix", source: onefix(), runs_from: "library", origin: { file: "ops/line/onefix.cast", files: [] }, ...over });

describe("a segment the pool published, against the file the checkout composes", () => {
  test("an older copy: the stations that differ, nothing else", () => {
    const root = checkout();
    const drift = segmentDrift(path.join(root, "ops/line/onefix.cast"), [row()]);
    expect(drift.map((d) => [d.slug, d.file, d.stations, d.unreadable])).toEqual([["land", path.join(root, "ops/line/land.cast"), ["merge"], undefined]]);
  });

  test("the same copy: nothing to say", () => {
    const root = checkout();
    expect(segmentDrift(path.join(root, "ops/line/onefix.cast"), [row({ source: NOW })])).toEqual([]);
  });

  test("a copy that only extends a file by path does not parse on its own, and says so", () => {
    const root = checkout();
    const [d] = segmentDrift(path.join(root, "ops/line/onefix.cast"), [row({ source: STUB, origin: { file: ".codecast/flows/land.cast", files: [] } })]);
    expect(d?.unreadable).toBeTruthy();
    expect(d?.unreadable).not.toContain(os.tmpdir());
  });

  test("a segment with no file here (a shipped one) is left out, whatever the pool publishes under its name", () => {
    const root = checkout();
    fs.writeFileSync(path.join(root, "ops/line/onefix.cast"), onefix("decide"));
    expect(segmentDrift(path.join(root, "ops/line/onefix.cast"), [row({ slug: "decide", name: "decide" })])).toEqual([]);
  });
});

describe("the published copy a save pins (convex flowVersions.ts publishedSegment)", () => {
  test("the library's, else the newest published, never one pinned to its repo", () => {
    const library = row({ _id: "lib", runs_from: "library", updated_at: 1 });
    const newer = row({ _id: "newer", updated_at: 3 });
    const repo = row({ _id: "repo", runs_from: "repo", updated_at: 9 });
    expect(pinnedSegment([newer, library, repo], "land")?._id).toBe("lib");
    expect(pinnedSegment([row({ _id: "older", updated_at: 2 }), newer, repo], "land")?._id).toBe("newer");
    expect(pinnedSegment([repo], "land")).toBeNull();
  });
});

describe("what publish and save print", () => {
  test("which copy runs, where it differs, and the file that holds the stations to publish first", () => {
    const root = checkout();
    // onefix beside the stub composes the stub, which holds no stations: the words name the file it extends.
    fs.writeFileSync(path.join(root, ".codecast/flows/onefix.cast"), onefix());
    expect(segmentDriftWords(path.join(root, ".codecast/flows/onefix.cast"), "onefix", [row()], root)).toEqual([
      "! onefix runs land as the pool published it (Ana Lopez, 2026-11-23 03:33), which differs from .codecast/flows/land.cast here at merge. Publish ops/line/land.cast first (cast flow publish ops/line/land.cast), then onefix again.",
    ]);
  });

  test("publishing a segment names the library flows that keep an older pin of it, only when it changed", () => {
    const root = checkout();
    const landFile = path.join(root, "ops/line/land.cast");
    const others = [libraryOnefix(), libraryOnefix({ _id: "k57mine", slug: "change", name: "change", runs_from: null })];
    expect(staleComposers(landFile, "land", [row(), ...others])).toEqual(["onefix"]);
    expect(segmentDriftWords(landFile, "land", [row(), ...others], root)).toEqual([
      "! onefix composes land and keeps the copy pinned when it was last published: publish it again so its next runs read this one.",
    ]);
    expect(staleComposers(landFile, "land", [row({ source: NOW }), ...others])).toEqual([]);
    expect(staleComposers(landFile, "land", others)).toEqual([]);
  });
});

describe("cast flow save", () => {
  test("saves, then says the version pins an older published segment than the file beside it", async () => {
    const root = checkout();
    const posts: string[] = [];
    const cliPost = async (route: string) => {
      posts.push(route);
      if (route === "/cli/workflows/pool") return { flows: [row(), libraryOnefix()] };
      if (route === "/cli/flows/versions") return { slug: "onefix", runs_from: "library", versions: [{ n: 51, id: "v51", at: 0, by: null, changed: [], restorable: true, current: true }] };
      return {};
    };
    const flow = new Command("flow").exitOverride();
    registerFlowVersionCommands(flow, { cliPost, realCwd: () => root, readWorkspace: async () => ({ kind: "team", teamId: "t1", name: "Acme" }) as never, directoryWorkspace: async () => ({}) as never, writeWorkspace: async () => ({}) as never });
    const out = spyOn(console, "log").mockImplementation(() => {});
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      await flow.parseAsync(["save", "ops/line/onefix.cast"], { from: "user" });
      expect(out.mock.calls.map((c) => String(c[0]))).toEqual(["onefix  v51  7 stations  library"]);
      expect(err.mock.calls.map((c) => String(c[0]))).toEqual([
        "! onefix runs land as the pool published it (Ana Lopez, 2026-11-23 03:33), which differs from ops/line/land.cast here at merge. Publish ops/line/land.cast first (cast flow publish ops/line/land.cast), then onefix again.",
      ]);
      // The pool is read before the save, as the save finds it.
      expect(posts.indexOf("/cli/workflows/pool")).toBeLessThan(posts.indexOf("/cli/workflows/upsert"));
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});
