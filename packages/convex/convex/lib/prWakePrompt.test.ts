import { describe, expect, test } from "bun:test";
import { buildWakePrompt, type CommentLine } from "./prWakePrompt";

const pr: any = { number: 12, title: "Make pushes first class", repository: "codecast-sh/codecast", head_ref: "feat/x", base_ref: "main" };
const comment = (i: number, over: Partial<CommentLine> = {}): CommentLine => ({ author: "samvit", association: "MEMBER", content: `ask number ${i}`, ...over });
const build = (comments: CommentLine[]) => buildWakePrompt({ pr, comments, reason: "issue_comment_created" });

describe("comments in the wake prompt", () => {
  test("the section covers ordinary comments too", () => {
    const prompt = build([comment(1)]);
    expect(prompt).toContain("## Comments waiting for an answer");
    expect(prompt).not.toContain("Unresolved review comments");
  });

  test("with more than 25, the newest 25 show in time order and one line counts the older ones", () => {
    const prompt = build(Array.from({ length: 30 }, (_, i) => comment(i + 1)));
    expect(prompt).not.toContain("ask number 5\n");
    expect(prompt).toContain("ask number 6\n");
    expect(prompt).toContain("ask number 30");
    expect(prompt.indexOf("ask number 6\n")).toBeLessThan(prompt.indexOf("ask number 30"));
    expect(prompt).toContain("5 older comments are not shown");
  });

  test("one older comment is counted in the singular, and nothing is said when all fit", () => {
    expect(build(Array.from({ length: 26 }, (_, i) => comment(i + 1)))).toContain("1 older comment is not shown");
    expect(build(Array.from({ length: 25 }, (_, i) => comment(i + 1)))).not.toContain("not shown");
  });

  test("a page comment keeps 2000 characters, a line comment 400, and a cut says so with the link", () => {
    const long = "x".repeat(1900) + " end-of-list";
    const page = build([comment(1, { content: long, url: "https://github.com/c/1" })]);
    expect(page).toContain("end-of-list");
    expect(page).not.toContain("cut at");

    const cutPage = build([comment(1, { content: "y".repeat(2500), url: "https://github.com/c/1" })]);
    expect(cutPage).toContain("[truncated]");
    expect(cutPage).toContain("(cut at 2000 characters. The rest: https://github.com/c/1)");

    const cutLine = build([comment(1, { content: "z".repeat(900), file_path: "a.ts", line_number: 3 })]);
    expect(cutLine).toContain("(cut at 400 characters. The rest is on the pull request.)");
  });

  test("a page comment is fenced as a pull request comment, a line comment as a review comment", () => {
    expect(build([comment(1)])).toContain('GitHub pull request comment by @samvit (author_association MEMBER)');
    expect(build([comment(1, { file_path: "a.ts", line_number: 2 })])).toContain('GitHub review comment by @samvit (author_association MEMBER) on a.ts:2');
  });
});
