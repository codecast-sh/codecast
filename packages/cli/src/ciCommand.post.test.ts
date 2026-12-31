import { describe, expect, test } from "bun:test";
import { postReport } from "./ciCommand.js";

const sha = "ab".repeat(20);

describe("cast ci post", () => {
  test("a line per run, and ok only when GitHub took every one", () => {
    expect(postReport({ sha, posts: [{ run_kind: "main", posted: true, state: "success" }] })).toEqual({ lines: ["main run of abababababab: posted success"], ok: true });
    expect(postReport({ sha, posts: [{ run_kind: "main", posted: true, state: "failure" }, { run_kind: "landing", posted: false, reason: "GitHub answered 403" }] })).toEqual({
      lines: ["main run of abababababab: posted failure", "landing run of abababababab: not posted: GitHub answered 403"], ok: false,
    });
  });

  test("nothing stored is said, and is not ok", () => {
    expect(postReport({ sha, posts: [] })).toEqual({ lines: ["Nothing to post: codecast holds no CI run on abababababab."], ok: false });
  });
});
