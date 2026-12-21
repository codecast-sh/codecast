// A script (a codemod, a generator, a formatter run as `bun scripts/x.ts`) names nothing it writes. A changed file no
// call names, saved while a session's script ran, is that session's only when the run is tied to it: its output or
// its text says so (scriptRuns.ts). The save time alone credited one waiting session with twenty files of other
// sessions' work, and denied it its own generator's output because other sessions' commands ran beside it (ct-116144).
// Synthetic only.
import { beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { attributeEdits } from "./attribute";
import { updateSyncRecord } from "../syncLedger";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir";
isolateCodecastDirEachTest("cast-attr-spans-");

let root: string;
let dir: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "attr-spans-root-")));
  fs.mkdirSync(path.join(root, ".git"));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "attr-spans-transcripts-"));
});

const iso = (at: number) => new Date(at).toISOString();
/** A Bash call and its result: the command's span runs from the call's stamp to the result's. */
const ran = (id: string, command: string, from: number, to: number, cwd = root, extra: Record<string, unknown> = {}, output = "ok") => [
  JSON.stringify({ type: "assistant", timestamp: iso(from), cwd, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command, ...extra } }] } }),
  JSON.stringify({ type: "user", timestamp: iso(to), cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output }] } }),
];

function transcript(name: string, lines: string[], conversation: string): void {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  updateSyncRecord(file, { conversationId: conversation });
}

/** A file in the checkout, last modified at `at`. */
function wrote(rel: string, at: number): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, "x");
  fs.utimesSync(abs, at / 1000, at / 1000);
}

/** A script in the checkout, saved long before anything ran. */
function script(rel: string, text: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}
const ownerOf = (a: ReturnType<typeof attributeEdits>, p: string) => a.owners.get(p)?.conversationId;
const CODEMOD = `import * as fs from "node:fs";\nfs.writeFileSync("src/generated.ts", "x");\n`;
// The real generator's shape: it names no output, only its type, beside itself.
const FIXTURE_GEN = `import * as fs from "node:fs";\nimport * as path from "node:path";\nconst dir = import.meta.dir;\nfor (const f of fs.readdirSync(dir)) {\n  const file = path.join(dir, f);\n  fs.writeFileSync(file.replace(/\\.cast$/, ".json"), "{}");\n}\n`;

describe("a file saved while a session's command ran", () => {
  // jx73rvx's own commands: waits just under ten minutes, a screenshot loop, a test run, a script working elsewhere.
  test("is not that session's when nothing ties the command to it", () => {
    const t = Date.now() - 3_600_000;
    script("scripts/shoot.ts", `import * as fs from "node:fs";\nfs.writeFileSync("/tmp/shot.png", "x");\n`);
    const commands = ["sleep 540; ls -lT /tmp/shots", "for i in $(seq 1 38); do ps -p 82476 >/dev/null || break; sleep 15; done; tail -30 /tmp/out", "bun test", "cast check web", "bun scripts/shoot.ts"];
    const lines = commands.flatMap((c, k) => ran(`c${k}`, c, t + k * 600_000, t + k * 600_000 + 570_000));
    transcript("waiter", lines, "conv_waiter");
    const theirs = commands.map((_, k) => `infra/call-scribe/f${k}.mjs`);
    theirs.forEach((p, k) => wrote(p, t + k * 600_000 + 200_000));
    const a = attributeEdits(root, theirs, { since: 0 });
    expect(theirs.map((p) => ownerOf(a, p))).toEqual(theirs.map(() => undefined));
    // Only the script's run is worth a word: a wait or a test run is no reason to suspect the file.
    expect([...a.unproven]).toEqual([[theirs[4], ["conv_waiter"]]]);
  });

  test("a command run from another directory, left in the background, or one that moves the tree says nothing", () => {
    const t = Date.now() - 60_000;
    script("scripts/codemod.ts", CODEMOD);
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "attr-spans-elsewhere-")));
    transcript("away", ran("c1", "bun scripts/codemod.ts", t, t + 5_000, elsewhere), "conv_away");
    transcript("bg", ran("c2", "bun scripts/codemod.ts", t, t + 1_000, root, { run_in_background: true }), "conv_bg");
    transcript("pull", ran("c3", "git pull --rebase --autostash; bun scripts/codemod.ts", t, t + 5_000), "conv_pull");
    wrote("src/generated.ts", t + 500);
    expect(ownerOf(attributeEdits(root, ["src/generated.ts"], { since: 0 }), "src/generated.ts")).toBeUndefined();
  });
});

describe("a file a session's script wrote is the session's", () => {
  const t = Date.now() - 60_000;
  let calls = 0;
  /** Other sessions always have a command running in a busy checkout. */
  const busy = () => ["one", "two"].forEach((n) => transcript(n, ran(`b-${n}`, "bun test", t - 20_000, t + 40_000), `conv_${n}`));
  const credited = (command: string, files: string[], output = "ok") => {
    busy();
    // A transcript of its own each time: only what one appended is read again, so a rewritten one keeps its old credits.
    fs.rmSync(path.join(dir, `mine-${calls}.jsonl`), { force: true });
    const id = `mine-${++calls}`;
    transcript(id, ran(id, command, t, t + 5_000, root, {}, output), `conv_${id}`);
    for (const f of files) wrote(f, t + 3_000);
    const a = attributeEdits(root, files, { since: 0 });
    return files.map((f) => ownerOf(a, f)?.replace(id, "mine"));
  };

  test("when the script writes its type beside itself, and only there", () => {
    script("web/fixtures/flow/gen.ts", FIXTURE_GEN);
    expect(credited("cd web/fixtures && timeout 250 bun flow/gen.ts && git status --short", ["web/fixtures/flow/loop.json", "web/fixtures/flow/notes.md", "web/other.json"]))
      .toEqual(["conv_mine", undefined, undefined]);
  });

  test("when the script's text, or a module it imports, names the path", () => {
    script("scripts/codemod.ts", CODEMOD);
    script("lib/paths.ts", `export const OUT = "web/lib/flows.generated.ts";\n`);
    script("scripts/gen.ts", `import { OUT } from "../lib/paths";\nimport * as fs from "node:fs";\nfs.writeFileSync(OUT, "x");\n`);
    script("package.json", JSON.stringify({ scripts: { gen: "bun scripts/gen.ts" } }));
    expect(credited("bun scripts/codemod.ts && bun run gen", ["src/generated.ts", "web/lib/flows.generated.ts", "src/theirs.ts"])).toEqual(["conv_mine", "conv_mine", undefined]);
  });

  // Scripts that write one named file, or run a neighbour, would else claim every file of that type in their folder.
  test("not when the script only runs it, or writes another file of its type", () => {
    script("scripts/deploy.sh", `cd "$(dirname "$0")/.."\necho hi > out/log.txt\nbash scripts/build.sh\n`);
    script("scripts/record.ts", `import * as fs from "node:fs";\nfs.writeFileSync(import.meta.dir + "/cases.json", "{}");\n`);
    expect(credited("bash scripts/deploy.sh; bun scripts/record.ts", ["scripts/build.sh", "scripts/other.json", "out/log.txt", "scripts/cases.json"])).toEqual([undefined, undefined, "conv_mine", "conv_mine"]);
  });

  test("when a formatter was given it or its directory, never the whole checkout", () => {
    expect(credited("bunx prettier --write web/a.ts lib", ["web/a.ts", "lib/b.ts", "web/c.ts"])).toEqual(["conv_mine", "conv_mine", undefined]);
    expect(credited("bunx prettier --write .", ["web/d.ts"])).toEqual([undefined]);
    expect(credited("bunx prettier --check lib", ["lib/e.ts"])).toEqual([undefined]);
  });

  test("when the run's output says it wrote it, whenever the file was last saved", () => {
    busy();
    transcript("mine", ran("m1", "timeout 300 bun packages/cli/scripts/gen.ts 2>&1 | tail -3", t, t + 5_000, root, {}, `wrote ${root}/web/flows.generated.ts\nchecked web/theirs.ts`), "conv_mine");
    // A pull with an autostash saved it again since.
    wrote("web/flows.generated.ts", t + 50_000);
    wrote("web/theirs.ts", t + 3_000);
    const a = attributeEdits(root, ["web/flows.generated.ts", "web/theirs.ts"], { since: 0 });
    expect(ownerOf(a, "web/flows.generated.ts")).toBe("conv_mine");
    expect(ownerOf(a, "web/theirs.ts")).toBeUndefined();
  });

  test("not when the output says it was not written, would be, or was a dry run", () => {
    const said = ["error: not written: web/theirs.ts", "would have written web/theirs.ts", "dry run: wrote web/theirs.ts", "Dry run\nwrote web/theirs.ts"];
    for (const output of said) expect([output, credited("bun scripts/x.ts", ["web/theirs.ts"], output)]).toEqual([output, [undefined]]);
    expect(credited("bun scripts/x.ts", ["web/mine.ts"], "  ✓ Wrote web/mine.ts")).toEqual(["conv_mine"]);
  });

  test("not when the script only reads it, or was given it and writes elsewhere", () => {
    script("scripts/report.ts", `import * as fs from "node:fs";\nconst text = fs.readFileSync("web/theirs.ts", "utf-8");\nfs.writeFileSync("/tmp/report.html", text);\n`);
    script("scripts/named.ts", `import * as fs from "node:fs";\nconst SRC = "web/theirs.ts";\nconst text = fs.readFileSync(SRC, "utf-8");\nfs.writeFileSync(process.env.OUT + "/r.html", text);\n`);
    script("scripts/count.py", `import sys\nn = len(open(sys.argv[1]).read())\nopen("/tmp/n", "w").write(str(n))\n`);
    script("scripts/fix.py", `import sys\np = sys.argv[1]\ns = open(p).read()\nopen(p, "w").write(s)\n`);
    expect(credited("bun scripts/report.ts; bun scripts/named.ts; python3 scripts/count.py web/theirs.ts", ["web/theirs.ts"])).toEqual([undefined]);
    expect(credited("python3 scripts/fix.py web/theirs.ts", ["web/theirs.ts"])).toEqual(["conv_mine"]);
  });

  test("but not when two sessions' runs of it overlapped, or another session's call names it", () => {
    script("scripts/codemod.ts", CODEMOD);
    transcript("a", ran("a1", "bun scripts/codemod.ts", t, t + 5_000), "conv_a");
    transcript("b", ran("b1", "bun scripts/codemod.ts", t, t + 5_000), "conv_b");
    wrote("src/generated.ts", t + 3_000);
    const both = attributeEdits(root, ["src/generated.ts"], { since: 0 });
    expect(ownerOf(both, "src/generated.ts")).toBeUndefined();
    expect(both.unproven.get("src/generated.ts")?.sort()).toEqual(["conv_a", "conv_b"]);
    const edit = JSON.stringify({ type: "assistant", timestamp: iso(t - 10_000), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: path.join(root, "src/generated.ts") } }] } });
    transcript("editor", [edit], "conv_editor");
    expect(ownerOf(attributeEdits(root, ["src/generated.ts"], { since: 0 }), "src/generated.ts")).toBe("conv_editor");
  });

  test("a run left open when a read stops is closed by the next read", () => {
    script("scripts/codemod.ts", CODEMOD);
    const [call, result] = ran("c1", "bun scripts/codemod.ts", t, t + 5_000);
    const file = path.join(dir, "split.jsonl");
    fs.writeFileSync(file, call + "\n");
    updateSyncRecord(file, { conversationId: "conv_split" });
    wrote("src/generated.ts", t + 2_000);
    expect(ownerOf(attributeEdits(root, ["src/generated.ts"], { since: 0 }), "src/generated.ts")).toBeUndefined();
    fs.appendFileSync(file, result + "\n");
    expect(ownerOf(attributeEdits(root, ["src/generated.ts"], { since: 0 }), "src/generated.ts")).toBe("conv_split");
  });
});

// ct-110447: in an isolated worktree every save is its one session's, whatever command made it.
test("in a linked worktree one session worked in, a save during any of its commands is its own; not once a second one works there", () => {
  const t = Date.now() - 60_000;
  fs.rmSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git"), "gitdir: /elsewhere\n");
  transcript("mine", ran("c1", "RATCHET_WRITE=prune bun test ratchet.test.ts", t, t + 5_000), "conv_mine");
  wrote("ratchet/baseline.txt", t + 3_000);
  expect(ownerOf(attributeEdits(root, ["ratchet/baseline.txt"], { since: 0 }), "ratchet/baseline.txt")).toBe("conv_mine");
  transcript("second", ran("c2", "ls", t + 20_000, t + 21_000), "conv_second");
  expect(ownerOf(attributeEdits(root, ["ratchet/baseline.txt"], { since: 0 }), "ratchet/baseline.txt")).toBeUndefined();
});
