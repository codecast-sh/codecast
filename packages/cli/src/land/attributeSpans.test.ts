// A command that names nothing it writes (a codemod, a generator, a formatter run as `bun scripts/x.ts`) left its
// files unattributed, so `cast flow run` committed the session's change without them (ct-112973, ct-110447). A changed
// file no call names, last modified while exactly one session's shell command ran in the checkout, is that session's.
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
const ran = (id: string, command: string, from: number, to: number, cwd = root, extra: Record<string, unknown> = {}) => [
  JSON.stringify({ type: "assistant", timestamp: iso(from), cwd, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command, ...extra } }] } }),
  JSON.stringify({ type: "user", timestamp: iso(to), cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } }),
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

describe("a file a session's command wrote without naming it", () => {
  test("is the session's whose command ran when the file was written", () => {
    const t = Date.now() - 60_000;
    transcript("codemod", ran("c1", "bun scripts/codemod.ts", t, t + 5_000), "conv_codemod");
    transcript("idle", ran("c2", "git status", t - 30_000, t - 29_000), "conv_idle");
    wrote("src/generated.ts", t + 3_000);
    const a = attributeEdits(root, ["src/generated.ts"], { since: 0 });
    expect(a.owners.get("src/generated.ts")?.conversationId).toBe("conv_codemod");
  });

  test("is nobody's when two sessions' commands ran then, or when none did", () => {
    const t = Date.now() - 60_000;
    transcript("one", ran("c1", "bun run format", t, t + 10_000), "conv_one");
    transcript("two", ran("c2", "bun test", t + 2_000, t + 8_000), "conv_two");
    wrote("both.ts", t + 5_000);
    wrote("later.ts", t + 30_000);
    const a = attributeEdits(root, ["both.ts", "later.ts"], { since: 0 });
    expect(a.owners.get("both.ts")).toBeUndefined();
    expect(a.owners.get("later.ts")).toBeUndefined();
  });

  test("a command run from another directory, or left in the background, credits nothing", () => {
    const t = Date.now() - 60_000;
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "attr-spans-elsewhere-")));
    transcript("away", ran("c1", "bun scripts/codemod.ts", t, t + 5_000, elsewhere), "conv_away");
    transcript("bg", ran("c2", "bun run dev", t, t + 1_000, root, { run_in_background: true }), "conv_bg");
    wrote("a.ts", t + 500);
    const a = attributeEdits(root, ["a.ts"], { since: 0 });
    expect(a.owners.get("a.ts")).toBeUndefined();
  });

  test("a git command that moves the tree, or a command that ran past ten minutes, credits nothing", () => {
    const t = Date.now() - 30 * 60_000;
    transcript("pull", ran("c1", "git pull --rebase --autostash", t, t + 5_000), "conv_pull");
    transcript("suite", ran("c2", "bun test", t + 60_000, t + 60_000 + 11 * 60_000), "conv_suite");
    wrote("stashed.ts", t + 2_000);
    wrote("saved.ts", t + 5 * 60_000);
    const a = attributeEdits(root, ["stashed.ts", "saved.ts"], { since: 0 });
    expect(a.owners.get("stashed.ts")).toBeUndefined();
    expect(a.owners.get("saved.ts")).toBeUndefined();
  });

  // The tradeoff, pinned: a span cannot tell who saved a file, so a person's save during one session's test run is
  // that session's (attribute.ts header).
  test("a person's save during one session's command counts as that session's", () => {
    const t = Date.now() - 60_000;
    transcript("suite", ran("c1", "bun test", t, t + 5 * 60_000), "conv_suite");
    wrote("saved-by-a-person.ts", t + 2 * 60_000);
    const a = attributeEdits(root, ["saved-by-a-person.ts"], { since: 0 });
    expect(a.owners.get("saved-by-a-person.ts")?.conversationId).toBe("conv_suite");
  });

  test("a file another session's call names stays that session's", () => {
    const t = Date.now() - 60_000;
    const edit = JSON.stringify({ type: "assistant", timestamp: iso(t - 10_000), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: path.join(root, "a.ts") } }] } });
    transcript("editor", [edit], "conv_editor");
    transcript("tests", ran("c1", "bun test", t, t + 5_000), "conv_tests");
    wrote("a.ts", t + 2_000);
    const a = attributeEdits(root, ["a.ts"], { since: 0 });
    expect(a.owners.get("a.ts")?.conversationId).toBe("conv_editor");
  });

  test("a span left open when a read stops is closed by the next read", () => {
    const t = Date.now() - 60_000;
    const [call, result] = ran("c1", "bun scripts/gen.ts", t, t + 5_000);
    const file = path.join(dir, "split.jsonl");
    fs.writeFileSync(file, call + "\n");
    updateSyncRecord(file, { conversationId: "conv_split" });
    wrote("gen.ts", t + 2_000);
    expect(attributeEdits(root, ["gen.ts"], { since: 0 }).owners.get("gen.ts")).toBeUndefined();
    fs.appendFileSync(file, result + "\n");
    expect(attributeEdits(root, ["gen.ts"], { since: 0 }).owners.get("gen.ts")?.conversationId).toBe("conv_split");
  });
});
