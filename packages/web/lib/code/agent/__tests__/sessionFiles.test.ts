import { describe, expect, test } from "bun:test";
import { readPaths, sessionFiles } from "../sessionFiles";

const root = "/Users/me/repo";
const files = new Set(["src/a.ts", "src/b.ts", "src/c.ts", "docs/guide.md"]);
const isFile = (p: string) => files.has(p);

describe("sessionFiles", () => {
  test("groups by the strongest touch, newest first within a group", () => {
    const out = sessionFiles({
      root,
      cwd: "/Users/me/repo",
      isFile,
      messages: [
        { role: "user", content: "look at src/a.ts and docs/guide.md" },
        { role: "assistant", tool_calls: [{ name: "Read", input: { file_path: "/Users/me/repo/src/a.ts" } }] },
        { role: "assistant", tool_calls: [{ name: "Read", input: JSON.stringify({ file_path: "/Users/me/repo/src/b.ts" }) }] },
        { role: "assistant", tool_calls: [{ name: "Edit", input: { file_path: "/Users/me/repo/src/a.ts", old_string: "x", new_string: "y" } }] },
        { role: "assistant", content: "Changed `src/a.ts`; see also /Users/me/repo/src/c.ts." },
      ],
    });
    expect(out).toEqual([
      { path: "src/a.ts", kind: "edited" },
      { path: "src/b.ts", kind: "read" },
      { path: "src/c.ts", kind: "mentioned" },
      { path: "docs/guide.md", kind: "mentioned" },
    ]);
  });

  test("drops folders, missing files and paths outside the vault", () => {
    const out = sessionFiles({
      root,
      cwd: "/Users/me/repo",
      isFile,
      messages: [
        { role: "assistant", content: "src/ and src/missing.ts and /Users/me/elsewhere/src/a.ts" },
        { role: "assistant", tool_calls: [{ name: "Write", input: { file_path: "/Users/me/other/src/a.ts" } }] },
      ],
    });
    expect(out).toEqual([]);
  });

  test("relative mentions resolve against the session's folder, not the vault root", () => {
    const out = sessionFiles({ root, cwd: "/Users/me/repo/src", isFile, messages: [{ role: "assistant", content: "in ./b.ts" }] });
    expect(out).toEqual([{ path: "src/b.ts", kind: "mentioned" }]);
  });

  test("readPaths ignores tools that do not read a file", () => {
    expect(readPaths({ name: "Bash", input: { command: "cat /repo/src/a.ts" } })).toEqual([]);
    expect(readPaths({ name: "Read", input: { file_path: "relative.ts" } })).toEqual([]);
  });
});
