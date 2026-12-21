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
