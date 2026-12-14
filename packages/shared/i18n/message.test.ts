import { describe, expect, test } from "bun:test";
import { formatMessage, messageArgs, MessageSyntaxError, parseMessageFor } from "./message";

describe("i18n message syntax", () => {
  test("plain text is itself", () => {
    expect(formatMessage("Save changes")).toBe("Save changes");
    expect(formatMessage("It's ready")).toBe("It's ready");
    expect(formatMessage("{{not ours}} braces")).toBe("{{not ours}} braces");
  });

  test("an argument prints its value; a missing one prints nothing", () => {
    expect(formatMessage("Signed in as {email}", { email: "ada@x.io" })).toBe("Signed in as ada@x.io");
    expect(formatMessage("{count} of {total}", { count: 2, total: 5 })).toBe("2 of 5");
    expect(formatMessage("Hi {name}", {})).toBe("Hi ");
    expect(formatMessage("{count} sessions", { count: 1200 })).toBe("1200 sessions");
  });

  test("English plural picks one for 1 and other otherwise, with # for the number", () => {
    const message = "{count, plural, one {# session} other {# sessions}}";
    expect(formatMessage(message, { count: 1 }, "en")).toBe("1 session");
    expect(formatMessage(message, { count: 0 }, "en")).toBe("0 sessions");
    expect(formatMessage(message, { count: 12 }, "en")).toBe("12 sessions");
  });

  test("Chinese has the one form for every number", () => {
    const message = "{count, plural, other {{count} 个会话}}";
    expect(formatMessage(message, { count: 1 }, "zh-CN")).toBe("1 个会话");
    expect(formatMessage(message, { count: 12 }, "zh-CN")).toBe("12 个会话");
  });

  test("an exact choice outranks a form", () => {
    const message = "{count, plural, =0 {No sessions} =1 {One session} other {# sessions}}";
    expect(formatMessage(message, { count: 0 })).toBe("No sessions");
    expect(formatMessage(message, { count: 1 })).toBe("One session");
    expect(formatMessage(message, { count: 3 })).toBe("3 sessions");
  });

  test("a select names its choice by a string", () => {
    const message = "{kind, select, session {This session} task {This task} other {This item}}";
    expect(formatMessage(message, { kind: "task" })).toBe("This task");
    expect(formatMessage(message, { kind: "doc" })).toBe("This item");
    expect(formatMessage(message, {})).toBe("This item");
  });

  test("choices nest, and # belongs to the nearest plural", () => {
    const message = "{who, select, you {You have {count, plural, one {# draft} other {# drafts}}} other {# shared}}";
    expect(formatMessage(message, { who: "you", count: 1 })).toBe("You have 1 draft");
    expect(formatMessage(message, { who: "you", count: 4 })).toBe("You have 4 drafts");
  });

  test("an apostrophe quotes a syntax character and doubles to one apostrophe", () => {
    expect(formatMessage("'{'not an argument'}'")).toBe("{not an argument}");
    expect(formatMessage("{n, plural, other {PR '#'#}}", { n: 42 })).toBe("PR #42");
    expect(formatMessage("It''s ready")).toBe("It's ready");
    expect(formatMessage("Don't {verb}", { verb: "stop" })).toBe("Don't stop");
  });

  test("a message that does not parse comes back as written", () => {
    expect(formatMessage("{count, plural, one {# session}}", { count: 2 })).toBe("{count, plural, one {# session}}");
    expect(formatMessage("{count")).toBe("{count");
    expect(formatMessage("a } b {x}", { x: 1 })).toBe("a } b {x}");
    expect(formatMessage("Issue #42", { x: 1 })).toBe("Issue #42");
  });

  test("parseMessageFor names what is wrong", () => {
    expect(() => parseMessageFor("{count, plural, one {# session}}")).toThrow(MessageSyntaxError);
    expect(() => parseMessageFor("{count, number}")).toThrow(/unknown argument type/);
    expect(() => parseMessageFor("{a b}")).toThrow(/expected , or }/);
    expect(() => parseMessageFor("tail }")).toThrow(/unmatched }/);
    expect(() => parseMessageFor("{count, plural, = {x} other {y}}")).toThrow(/expected a number after =/);
  });

  test("messageArgs lists each argument once", () => {
    expect(messageArgs(parseMessageFor("{a} and {b, plural, other {{a} {c}}}"))).toEqual(["a", "b", "c"]);
    expect(messageArgs(parseMessageFor("plain"))).toEqual([]);
  });
});
