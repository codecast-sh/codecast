// The two ways `cast flow run` got one session's change wrong in a shared checkout (ct-116144): it took other sessions'
// files saved while the session's commands ran, and left out the files its own scripts wrote and a file another session
// changed and committed after it. Synthetic only: the shapes are the real session's commands.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { previewSessionChange } from "./flowChange";
import { updateSyncRecord } from "../syncLedger";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir";
isolateCodecastDirEachTest("cast-flow-script-made-");

const MIN = 60_000;
const ME = "conv_mine_00", OTHER = "conv_other_0";
let root: string, dir: string, now: number;
const git = (at: number, ...args: string[]) => {
  const date = new Date(at).toISOString();
  const r = spawnSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
  if (r.status !== 0) throw new Error(r.stderr);
};
const put = (rel: string, text: string, at: number) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  fs.utimesSync(abs, at / 1000, at / 1000);
};
const call = (id: string, name: string, input: Record<string, unknown>, from: number, to: number) => [
  { type: "assistant", timestamp: new Date(from).toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } },
  { type: "user", timestamp: new Date(to).toISOString(), cwd: root, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } },
];
const transcript = (conversation: string, rows: object[]) => {
  const file = path.join(dir, `${conversation}.jsonl`);
  fs.writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  updateSyncRecord(file, { conversationId: conversation });
};

const GEN = `import * as fs from "node:fs";\nconst dir = import.meta.dir;\nfor (const f of fs.readdirSync(dir)) fs.writeFileSync(dir + "/" + f.replace(".cast", ".json"), "{}");\n`;
const FENCE = "import { Explorer } from './Explorer';\nexport const Fence = () => [\n  Explorer,\n];\nexport const title = 'a';\n";
const HEREDOC = `python3 - <<'EOF'\np='web/Fence.tsx'; s=open(p).read()\ns=s.replace("  Explorer,","  Reader,")\ns=s.replace("import { Explorer } from './Explorer';","import { Reader } from './Reader';")\nopen(p,'w').write(s)\nEOF`;
const MINE = FENCE.replace("import { Explorer } from './Explorer';", "import { Reader } from './Reader';").replace("  Explorer,", "  Reader,");

beforeEach(() => {
  now = Date.now();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-script-made-")));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-script-made-transcripts-"));
  git(now - 300 * MIN, "init", "-q", "-b", "main");
  put("web/Fence.tsx", FENCE, now - 300 * MIN);
  put("infra/worker.mjs", "1\n", now - 300 * MIN);
  git(now - 300 * MIN, "add", "-A");
  git(now - 300 * MIN, "commit", "-q", "-m", "base");
  // Another session changed and committed Fence.tsx after this session's heredoc.
  put("web/Fence.tsx", FENCE.replace("'a'", "'b'"), now - 100 * MIN);
  git(now - 100 * MIN, "commit", "-q", "-am", "theirs");
  put("web/Fence.tsx", MINE.replace("'a'", "'b'"), now - 100 * MIN);
  put("web/fixtures/gen.ts", GEN, now - 90 * MIN);
  put("web/fixtures/loop.json", "{}", now - 80 * MIN + 3_000);
  // Someone else's work, saved while this session waited.
  put("infra/worker.mjs", "2\n", now - 60 * MIN);
  put("infra/turns.mjs", "new\n", now - 60 * MIN);
  put("web/theirs.ts", "new\n", now - 80 * MIN + 2_000);
  transcript(ME, [
    ...call("m1", "Bash", { command: HEREDOC }, now - 200 * MIN, now - 200 * MIN + 1_000),
    ...call("m2", "Write", { file_path: path.join(root, "web/fixtures/gen.ts"), content: GEN }, now - 90 * MIN, now - 90 * MIN + 100),
    ...call("m3", "Bash", { command: "timeout 250 bun web/fixtures/gen.ts" }, now - 80 * MIN, now - 80 * MIN + 5_000),
    ...call("m4", "Bash", { command: "sleep 540; ls /tmp/shots" }, now - 65 * MIN, now - 56 * MIN),
  ]);
  transcript(OTHER, [
    ...call("o1", "Bash", { command: `python3 - <<'EOF'\np='web/Fence.tsx'; s=open(p).read()\nopen(p,'w').write(s.replace("title = 'a'","title = 'b'"))\nEOF` }, now - 101 * MIN, now - 101 * MIN + 500),
    ...call("o2", "Bash", { command: "bun test" }, now - 81 * MIN, now - 79 * MIN),
  ]);
});
afterEach(() => [root, dir].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const FILES = ["web/Fence.tsx", "web/fixtures/gen.ts", "web/fixtures/loop.json"];

test("the change holds what the session's scripts wrote and nobody else's files", async () => {
  const change = await previewSessionChange(root, ME, null, { fetch: false });
  expect(change.paths).toEqual(FILES);
  // Saved while its script ran, which wrote no such file: said, not taken.
  expect(change.leftOut.map((l) => l.path)).toEqual(["web/theirs.ts"]);
});

test("--only takes the files the session's scripts wrote", async () => {
  const change = await previewSessionChange(root, ME, FILES, { fetch: false });
  expect([change.paths, change.unmatched]).toEqual([FILES, []]);
});

test("--only takes an unproven file by its exact path, never by a glob", async () => {
  expect((await previewSessionChange(root, ME, ["web/theirs.ts"], { fetch: false })).paths).toEqual(["web/theirs.ts"]);
  const glob = await previewSessionChange(root, ME, ["web/*.ts"], { fetch: false });
  expect([glob.paths, glob.unmatched]).toEqual([[], ["web/*.ts"]]);
  // Its glob takes the session's own file, so nothing is unmatched: the one it leaves out is said by name, and no file outside it.
  put("infra/mine.ts", "new\n", now - 80 * MIN + 2_000);
  const both = await previewSessionChange(root, ME, ["web/**"], { fetch: false });
  expect([both.paths, both.unmatched, both.leftOut.map((l) => l.path)]).toEqual([FILES, [], ["web/theirs.ts"]]);
  expect((await previewSessionChange(root, ME, ["web/**", "web/theirs.ts"], { fetch: false })).paths).toEqual([...FILES, "web/theirs.ts"].sort());
});

test("a file with another session's uncommitted line beside this session's stays out, with why", async () => {
  put("web/Fence.tsx", `${MINE.replace("'a'", "'b'")}export const theirs = 1;\n`, now);
  const change = await previewSessionChange(root, ME, null, { fetch: false });
  expect(change.paths).not.toContain("web/Fence.tsx");
  expect([...change.leftOut, ...change.held].map((l) => l.path)).toContain("web/Fence.tsx");
});

test("a commit someone undid in the checkout is not the session's edit, though its call spells out both sides", async () => {
  git(now - 50 * MIN, "commit", "-q", "-m", "mine landed", "--", "web/Fence.tsx");
  put("web/Fence.tsx", FENCE.replace("'a'", "'b'"), now);
  expect((await previewSessionChange(root, ME, null, { fetch: false })).paths).not.toContain("web/Fence.tsx");
});

test("--only takes a file two sessions' runs of one generator both may have written", async () => {
  transcript("conv_third_0", call("t1", "Bash", { command: "bun web/fixtures/gen.ts" }, now - 80 * MIN, now - 80 * MIN + 5_000));
  const plain = await previewSessionChange(root, ME, null, { fetch: false });
  expect(plain.leftOut.map((l) => l.path)).toContain("web/fixtures/loop.json");
  const only = await previewSessionChange(root, ME, ["web/fixtures/loop.json"], { fetch: false });
  expect([only.paths, only.unmatched]).toEqual([["web/fixtures/loop.json"], []]);
});

// The session's two edits landed; someone then set one of them back and left that uncommitted. The session's calls
// hold both lines, but shipping the file would revert its own landed work.
const CFG = "export const limit = 1;\nexport const mode = 'slow';\nexport const size = 3;\n";
const EDITS = [["export const limit = 1;", "export const limit = 2;"], ["export const mode = 'slow';", "export const mode = 'fast';"]];
const LANDED = EDITS.reduce((s, [a, b]) => s.replace(a, b), CFG);
const kinds: Array<[string, () => object[]]> = [
  ["Edit calls", () => EDITS.flatMap(([old_string, new_string], k) => call(`e${k}`, "Edit", { file_path: path.join(root, "cfg.ts"), old_string, new_string }, now - 40 * MIN + k * 1_000, now - 40 * MIN + k * 1_000 + 100))],
  ["a python heredoc", () => call("h1", "Bash", { command: `python3 - <<'EOF'\np='cfg.ts'; s=open(p).read()\n${EDITS.map(([a, b]) => `s=s.replace("${a}","${b}")`).join("\n")}\nopen(p,'w').write(s)\nEOF` }, now - 40 * MIN, now - 40 * MIN + 500)],
];
const undo = (id: string, at: number) => call(id, "Edit", { file_path: path.join(root, "cfg.ts"), old_string: EDITS[1][1], new_string: EDITS[1][0] }, at, at + 100);
for (const [kind, calls] of kinds) for (const [who, rows] of [
  ["another session", () => undo("u1", now - 20 * MIN)],
  ["another session before a later commit of the file", () => undo("u1", now - 35 * MIN + 1)],
  ["nobody a transcript shows", () => []],
] as Array<[string, () => object[]]>) for (const color of ["auto", "always"]) {
  test(`a partial undo of what the session landed by ${kind}, made by ${who}, is not its change (color.ui=${color})`, async () => {
    // Coloured git output reads as no diff at all.
    git(now, "config", "color.ui", color);
    const commit = (at: number, text: string) => { put("cfg.ts", text, at); git(at, "add", "cfg.ts"); git(at, "commit", "-q", "-m", "cfg", "--", "cfg.ts"); };
    commit(now - 50 * MIN, CFG);
    commit(now - 36 * MIN, LANDED);
    if (who.includes("later commit")) commit(now - 30 * MIN, LANDED.replace("size = 3", "size = 4"));
    put("cfg.ts", fs.readFileSync(path.join(root, "cfg.ts"), "utf-8").replace(EDITS[1][1], EDITS[1][0]), now - 20 * MIN);
    put("own.ts", "mine\n", now);
    transcript(ME, [...calls(), ...call("w1", "Write", { file_path: path.join(root, "own.ts"), content: "mine\n" }, now, now)]);
    if (rows().length) transcript(OTHER, rows());
    expect((await previewSessionChange(root, ME, null, { fetch: false })).paths).toEqual(["own.ts"]);
  });
}

test("a line of another session's is not this session's because its call holds the same text, whole or in part", async () => {
  // Uncommitted since the last commit, by another session: never taken unsaid.
  transcript("conv_third_0", call("t1", "Edit", { file_path: path.join(root, "web/Fence.tsx"), old_string: "a", new_string: "b" }, now - 1_000, now));
  const theirs = await previewSessionChange(root, ME, null, { fetch: false });
  expect(theirs.paths).not.toContain("web/Fence.tsx");
  expect([...theirs.leftOut, ...theirs.held].map((l) => l.path)).toContain("web/Fence.tsx");
  // No transcript shows the writer, and the line is only part of one the session's command holds.
  fs.rmSync(path.join(dir, "conv_third_0.jsonl"));
  put("web/Fence.tsx", `${MINE.replace("'a'", "'b'")}open(p).read()\n`, now);
  expect((await previewSessionChange(root, ME, null, { fetch: false })).paths).not.toContain("web/Fence.tsx");
});

// Someone else deleting a block shares its closing lines with any block the session adds: that is no undo.
for (const known of [true, false]) test(`another commit that deleted an unrelated block${known ? "" : ", by nobody a transcript shows,"} leaves the session's own block its own`, async () => {
  const theirs = "export function b() {\n  if (x) {\n    run();\n  } else {\n    stop();\n  }\n}\n";
  const mine = "export function mine() {\n  if (y) {\n    go();\n  } else {\n    rest();\n  }\n}\n";
  const commit = (at: number, text: string) => { put("f.ts", text, at); git(at, "add", "f.ts"); git(at, "commit", "-q", "-m", "f", "--", "f.ts"); };
  commit(now - 50 * MIN, `export const a = 1;\n${theirs}`);
  commit(now - 30 * MIN, "export const a = 1;\n");
  put("f.ts", `export const a = 1;\n${mine}`, now - 40 * MIN);
  transcript(ME, call("h1", "Bash", { command: `python3 - <<'EOF'\np='f.ts'; s=open(p).read()\ns+='''\n${mine}'''\nopen(p,'w').write(s)\nEOF` }, now - 40 * MIN, now - 40 * MIN + 500));
  if (known) transcript(OTHER, call("d1", "Edit", { file_path: path.join(root, "f.ts"), old_string: theirs, new_string: "" }, now - 31 * MIN, now - 31 * MIN + 100));
  expect((await previewSessionChange(root, ME, null, { fetch: false })).paths).toContain("f.ts");
});

test("an undo of a landed line is seen however short the line is", async () => {
  const commit = (at: number, text: string) => { put("s.ts", text, at); git(at, "add", "s.ts"); git(at, "commit", "-q", "-m", "s", "--", "s.ts"); };
  commit(now - 50 * MIN, "a: 1,\nb: 1,\n");
  commit(now - 36 * MIN, "a: 2,\nb: 2,\n");
  put("s.ts", "a: 1,\nb: 2,\n", now - 20 * MIN);
  put("own.ts", "mine\n", now);
  transcript(ME, [
    ...call("h1", "Bash", { command: `python3 - <<'EOF'\np='s.ts'; s=open(p).read()\ns=s.replace("a: 1,","a: 2,").replace("b: 1,","b: 2,")\nopen(p,'w').write(s)\nEOF` }, now - 40 * MIN, now - 40 * MIN + 500),
    ...call("w1", "Write", { file_path: path.join(root, "own.ts"), content: "mine\n" }, now, now),
  ]);
  expect((await previewSessionChange(root, ME, null, { fetch: false })).paths).toEqual(["own.ts"]);
});

/** A package.json and its lockfile committed, then a command of the session's that rewrote some of them. */
async function afterCommand(command: string, wrote: string[], mine: object[] = [], theirs: object[] = []) {
  const files = ["package.json", "bun.lock", "web/package.json", "__snapshots__/a.snap", "gen/out.txt"];
  files.forEach((f) => put(f, "{}\n", now - 50 * MIN));
  git(now - 50 * MIN, "add", "-A", "--", ...files);
  git(now - 50 * MIN, "commit", "-q", "-m", "deps", "--", ...files);
  wrote.forEach((f) => put(f, `{ "x": 1 }\n`, now - 10 * MIN + 2_000));
  put("own.ts", "mine\n", now);
  transcript(ME, [...mine, ...call("c1", "Bash", { command }, now - 10 * MIN, now - 10 * MIN + 5_000), ...call("w1", "Write", { file_path: path.join(root, "own.ts"), content: "mine\n" }, now, now)]);
  transcript(OTHER, theirs);
  const change = await previewSessionChange(root, ME, null, { fetch: false });
  return { paths: change.paths, leftOut: change.leftOut.map((l) => l.path) };
}
const edited = (id: string, rel: string) => call(id, "Edit", { file_path: path.join(root, rel), old_string: "{}", new_string: "{ }" }, now - 12 * MIN, now - 12 * MIN + 100);

// Each case is a test of its own: attribution reads only what a transcript appended, so one rewritten keeps its old credits.
type Case = [string, string, string[], string[], string[], { mine?: string[]; theirs?: string[] }?];
const cases: Case[] = [
  ["an install takes the lockfile of the manifest the session edited", "bun install", ["bun.lock", "package.json"], ["bun.lock", "own.ts", "package.json"], [], { mine: ["package.json"] }],
  ["an added package takes the manifest and the lockfile", "bun add zod", ["bun.lock", "package.json"], ["bun.lock", "own.ts", "package.json"], []],
  ["a package added in a workspace member takes the root's lockfile", "cd web && bun add zod", ["bun.lock", "web/package.json"], ["bun.lock", "own.ts", "web/package.json"], []],
  // The lockfile then holds another session's dependency change.
  ["an install after only another session's manifest edit leaves the lockfile out", "bun install", ["bun.lock", "web/package.json"], ["own.ts"], ["bun.lock"], { theirs: ["web/package.json"] }],
  ["an install after both sessions' manifest edits leaves the lockfile out", "bun install", ["bun.lock", "package.json", "web/package.json"], ["own.ts", "package.json"], ["bun.lock"], { mine: ["package.json"], theirs: ["web/package.json"] }],
  ["an install after nobody's manifest edit leaves the lockfile out", "bun install", ["bun.lock"], ["own.ts"], ["bun.lock"]],
  ...["bun test -u", "make gen", "cargo fmt", "npx convex codegen"].map((c): Case => [`a file saved while \`${c}\` ran is left out by name`, c, ["__snapshots__/a.snap", "gen/out.txt"], ["own.ts"], ["__snapshots__/a.snap", "gen/out.txt"]]),
  // A shell edit whose targets only the shell works out.
  ...["sed -i 's/a/b/' gen/*.txt", "sed -i '' 's/a/b/' $(grep -rl a gen)", "for f in gen/out.txt; do sed -i 's/a/b/' \"$f\"; done", "find gen -name '*.txt' -exec sed -i 's/a/b/' {} +",
    "perl -pi -e 's/a/b/' $(grep -rl a gen)", "perl -pi -e 's/a/b/' gen/*.txt", "grep -rl a gen | xargs sed -i 's/a/b/'", "cp -r x/. gen/", "cp x/*.txt gen/", "cp x/out.txt gen", "echo 1 > gen/$f.txt",
    "bash -c 'sed -i s/a/b/ gen/*'", "tar -xzf gen.tgz"].map((c): Case => [`a file saved while \`${c}\` ran is left out by name`, c, ["gen/out.txt"], ["own.ts"], ["gen/out.txt"]]),
  // A test run writes a new snapshot unasked.
  ...["bun test gen/a.test.ts", "cd gen && bun test ./a.test.ts", "npx vitest run gen/a.test.ts", "bun test -u gen/a.test.ts"].map((c): Case => [`the snapshot of the test file \`${c}\` ran is the session's`, c, ["gen/__snapshots__/a.test.ts.snap"], ["gen/__snapshots__/a.test.ts.snap", "own.ts"], []]),
  ...["bun test", "bun test gen", "npm test"].map((c): Case => [`a snapshot saved while \`${c}\` ran is left out by name`, c, ["gen/__snapshots__/a.test.ts.snap", "gen/out.txt"], ["own.ts"], ["gen/__snapshots__/a.test.ts.snap"]]),
  ["a snapshot saved while a test ran in CI is nothing to name", "npx jest --ci gen/a.test.ts", ["gen/__snapshots__/a.test.ts.snap"], ["own.ts"], []],
  ["a file curl was told to write is the session's", "curl -fsSLo gen/out.txt https://example.com/x", ["gen/out.txt"], ["gen/out.txt", "own.ts"], []],
  ...["sleep 4", "grep -rn x .", "bun test", "cat gen/*.txt > /tmp/$f", "for f in gen/*; do cat $f; done"].map((c): Case => [`a file saved while \`${c}\` ran is nothing to name`, c, ["gen/out.txt"], ["own.ts"], []]),
];
for (const [name, command, wrote, paths, leftOut, by] of cases) test(name, async () => {
  const edits = (rels: string[] = []) => rels.flatMap((rel, k) => edited(`p${k}`, rel));
  expect(await afterCommand(command, wrote, edits(by?.mine), edits(by?.theirs))).toEqual({ paths, leftOut });
});
