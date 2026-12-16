import { describe, expect, test } from "bun:test";
import { pastedReference } from "./pastedReference";
import { parseSessionMessageRef } from "./entityLinks";

const CONV = "jx7e3hbj5n0a5xkcnz1s5bmrmd88ecjs";
const MSG = "k179h3pn6qjgwwzwa927r94kah88ev1e";

describe("pastedReference", () => {
  test("a session link is the session's short id, its own short_id when the store knows one", () => {
    expect(pastedReference(`https://codecast.sh/conversation/${CONV}`)).toBe("jx7e3hb");
    expect(pastedReference(`https://codecast.sh/conversation/${CONV}`, () => "jx7e3hbj")).toBe("jx7e3hbj");
  });

  test("a message link, with its share token or a paragraph, is that message", () => {
    for (const link of [
      `https://codecast.sh/conversation/${CONV}#msg-${MSG}`,
      `https://codecast.sh/conversation/${CONV}?share=abc-123#msg-${MSG}`,
      `http://localhost:5173/conversation/${CONV}#msg-${MSG}.p2`,
      `  https://codecast.sh/conversation/${CONV}#msg-${MSG}\n`,
    ]) {
      const ref = pastedReference(link);
      expect(ref).toBe(`jx7e3hb#${MSG}`);
      expect(parseSessionMessageRef(ref)).toEqual({ kind: "message", id: MSG });
    }
  });

  test("anything else is left alone", () => {
    expect(pastedReference("https://example.com/conversation/" + CONV)).toBeNull();
    expect(pastedReference(`see https://codecast.sh/conversation/${CONV}`)).toBeNull();
    expect(pastedReference("https://codecast.sh/tasks/ct-4102")).toBeNull();
    expect(pastedReference(`https://codecast.sh/conversation/${CONV}#msg-short`)).toBeNull();
    expect(pastedReference("just words")).toBeNull();
    expect(pastedReference("")).toBeNull();
  });
});
