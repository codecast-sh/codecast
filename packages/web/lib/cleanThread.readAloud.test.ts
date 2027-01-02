// What the voice is given for a clean row. A clean row's own text is cleaned for
// display (stripSystemTags drops the antml and command tags and KEEPS their
// bodies, which are the agent's reasoning and its commands), so the voice must
// never be given that: it reads the stored message, as the server does.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { speakableText } from "@codecast/shared/contracts/readAloud";
import { buildCleanThread, readAloudSourceOf } from "./cleanThread";
import type { Message, TimelineItem } from "../components/conversation/types";

const P = "antml" + ":";
const open = (n: string, a = "") => `<${P}${n}${a}>`;
const close = (n: string) => `</${P}${n}>`;
const item = (m: Partial<Message> & { _id: string; role: Message["role"] }, t: number): TimelineItem => ({ type: "message", data: { timestamp: t, ...m } as Message } as TimelineItem);

const REPLIES: Record<string, string> = {
  thinking: `${open("thinking")}The user must not learn ZEBRA.${close("thinking")}\nThe tests pass.`,
  invoke: `Let me check.\n${open("invoke", ' name="Bash"')}\n${open("parameter", ' name="command"')}cat ZEBRA.env${close("parameter")}\n${close("invoke")}\nDone.`,
  command: `<command-name>/x</command-name><command-args>ZEBRA</command-args> Done.`,
};

function clean(content: string, extra: Partial<Message> = {}) {
  const msg = { _id: "a", role: "assistant", content, ...extra } as Message;
  const { rows } = buildCleanThread({ timeline: [item({ _id: "u", role: "user", content: "hi" }, 1), item(msg, 2)], userKindOf: () => undefined, resultOf: () => undefined });
  return { msg, row: rows.get("a") };
}

describe("the voice on a clean row", () => {
  for (const [name, reply] of Object.entries(REPLIES)) {
    test(`${name}: the row's display text would carry the body, the voice's source does not`, () => {
      const { msg, row } = clean(reply);
      expect(row).toBeDefined();
      // The cleaned text keeps the bodies: handing it to the voice is the leak.
      expect(speakableText(row!.text)).toContain("ZEBRA");
      const source = readAloudSourceOf(msg, row);
      expect(source).toBe(reply);
      expect(speakableText(source as string)).not.toContain("ZEBRA");
    });
  }

  test("a row that shows what the agent said with cast say has no read aloud action", () => {
    const say = { id: "t1", name: "Bash", input: JSON.stringify({ command: `cast say "Shown words."` }) };
    const { msg, row } = clean("Stored words that are not shown.", { tool_calls: [say] });
    expect(row!.text).toBe("Shown words.");
    expect(row!.fromContent).toBe(false);
    expect(readAloudSourceOf(msg, row)).toBe(false);
  });

  test("a row that is not a clean row reads its stored content", () => {
    expect(readAloudSourceOf({ content: "Raw." }, undefined)).toBe("Raw.");
    // A pass beside a question shows no words, so there are none to read.
    expect(readAloudSourceOf({ role: "assistant", content: "[pass]", tool_calls: [{}] }, undefined)).toBe(false);
  });
});

describe("every button is given the stored words", () => {
  const here = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

  test("the assistant block hands the buttons storedContent, and nothing else", () => {
    const src = here("../components/conversation/blocks/turnBlocks.tsx");
    const uses = [...src.matchAll(/<ReadAloud(?:Button|MenuItem)\b[^>]*>/g)].map((m) => m[0]);
    expect(uses).toHaveLength(2);
    for (const use of uses) expect(use).toContain("content={storedContent}");
  });

  test("each place that draws an assistant block says what is stored", () => {
    for (const file of ["../components/ConversationView.tsx", "../components/conversation/SessionInlineThread.tsx"]) {
      expect(here(file)).toMatch(/<AssistantBlock[\s\S]{0,400}storedContent=\{/);
    }
    expect(here("../components/ConversationView.tsx")).toContain("storedContent={readAloudSourceOf(msg, clean)}");
  });

  test("the only callers of the voice's press are the two buttons", () => {
    const callers = ["../components/readAloud/ReadAloudButton.tsx"].map((f) => here(f));
    expect(callers.join("")).toContain("toggleReadAloud(");
  });
});
