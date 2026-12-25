import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scanChunk } from "./land/attribute.js";
import { ownVersion, replayEdits, writesTo } from "./workflow/ownLines.js";

const temps: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-attr-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Antigravity edit attribution and own-lines replay", () => {
  test("scanChunk credits edit_file, write_file, and run_command shell writes", () => {
    const root = tempDir();
    fs.mkdirSync(path.join(root, ".git"));
    const t1 = "2026-12-23T20:00:00Z";
    const t2 = "2026-12-23T20:01:00Z";
    const chunk = [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: t1,
        tool_calls: [
          { name: "edit_file", args: { Path: path.join(root, "src/a.ts"), Target: "old", Replacement: "new" } },
          { name: "write_file", args: { Path: path.join(root, "src/b.ts"), Content: "export const b = 1;\n" } },
          { name: "read_file", args: { Path: path.join(root, "src/readonly.ts") } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: t2,
        tool_calls: [
          { name: "run_command", args: { CommandLine: `echo hi > ${path.join(root, "src/c.txt")}` } },
        ],
      }),
    ].join("\n") + "\n";

    const state = { offset: 0, cwd: root, writes: {} as Record<string, number> };
    scanChunk(chunk, root, state);
    expect(state.writes).toEqual({
      "src/a.ts": Date.parse(t1),
      "src/b.ts": Date.parse(t1),
      "src/c.txt": Date.parse(t2),
    });
  });

  test("writesTo and replayEdits extract and replay Antigravity edits while skipping failed calls", () => {
    const root = tempDir();
    const transcript = path.join(root, "transcript_full.jsonl");
    const targetFile = path.join(root, "src/shared.ts");
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-23T20:00:00Z",
        tool_calls: [
          { name: "edit_file", args: { Path: targetFile, Target: "const a = 1;", Replacement: "const a = 2;" } },
          { name: "edit_file", args: { Path: targetFile, Target: "nonexistent", Replacement: "oops" } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "ok" }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "ERROR", error: "target not found" }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-23T20:00:10Z",
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: targetFile,
              Edits: [{ Target: "const c = 3;", Replacement: "const c = 4;" }],
            },
          },
        ],
      }),
      JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "ok" }),
    ];
    fs.writeFileSync(transcript, `${lines.join("\n")}\n`);

    const writes = writesTo([transcript], root, ["src/shared.ts"]);
    const info = writes.get("src/shared.ts")!;
    expect(info.ops).toHaveLength(2);
    const replayed = replayEdits("const a = 1;\nconst b = 10;\nconst c = 3;\n", info.ops);
    expect(replayed).toEqual({ ok: true, content: "const a = 2;\nconst b = 10;\nconst c = 4;\n" });

    // ownVersion replays Antigravity edits cleanly to separate them from another session's edits in a shared file.
    const base = "const a = 1;\n// ctx1\n// ctx2\n// ctx3\nconst b = 10;\n// ctx4\n// ctx5\n// ctx6\nconst c = 3;\n";
    const frozen = "const a = 2;\n// ctx1\n// ctx2\n// ctx3\nconst b = 99;\n// ctx4\n// ctx5\n// ctx6\nconst c = 4;\n";
    const cut = ownVersion({
      base,
      frozen,
      windows: [],
      mine: { id: "agy1", client: "antigravity", writes: info, lastWrite: info.lastSeen, recent: true },
      others: [{ id: "other1", client: "codex", writes: { ops: [], lastSeen: 0 }, lastWrite: info.lastSeen, recent: true }],
    });
    expect(cut).toEqual({
      ok: true,
      content: "const a = 2;\n// ctx1\n// ctx2\n// ctx3\nconst b = 10;\n// ctx4\n// ctx5\n// ctx6\nconst c = 4;\n",
      also: ["other1"],
    });
  });
});
