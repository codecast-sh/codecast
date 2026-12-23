// What an independent privacy review of the block remover found: a closing
// machine tag with no block open, names it did not know, an unquoted `/` before
// `>`, and markers that are not XML. Each leak is a test that fails on the
// remover this one replaced, and words that are dropped from the start or the
// end of a reply are said to be (READ_ALOUD_START_NOTE, READ_ALOUD_CUT_NOTE).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { READ_ALOUD_CUT_NOTE, READ_ALOUD_START_NOTE, readAloudChunks, speakableText } from "./readAloud";
import { machineName, scanMachineBlocks, stripMachineBlocks } from "./readAloudBlocks";

const SECRET = "hunter2";

/** The four leaks of the review, as written. */
const REVIEW_ROWS: Array<{ name: string; text: string; said: string }> = [
  { name: "a closer with no opener (a model that leaves out <think>)", text: `DB password is ${SECRET}.\n</think>\n\nThe tests pass.`, said: `${READ_ALOUD_START_NOTE}\nThe tests pass.` },
  {
    name: "a block ended early by a closer inside it",
    text: `<thinking>The parser ends at </thinking> too early, password ${SECRET}</thinking>\nDone.`,
    said: `${READ_ALOUD_START_NOTE}\nDone.`,
  },
  {
    name: "a tool_result whose text holds a closer, then a second closer",
    text: `<tool_result>\n  40\t body\n  41\t</tool_result>\n  42\tpassword is ${SECRET}\n</tool_result>\nDone.`,
    said: `${READ_ALOUD_START_NOTE}\nDone.`,
  },
  { name: "an unquoted value that ends in a slash", text: `<tool_result path=/etc/>password is ${SECRET}</tool_result>\n\nDone.`, said: "Done." },
];

describe("leaks found by the review", () => {
  for (const row of REVIEW_ROWS) {
    test(row.name, () => {
      expect(speakableText(row.text)).toBe(row.said);
      expect(speakableText(row.text)).not.toContain(SECRET);
    });
  }

  test("an unquoted value ending in a slash with no closer takes the rest", () => {
    expect(speakableText(`Before. <tool_result path=/etc/>${SECRET}`)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("a slash after a quote, a space or the name closes the tag, a slash after a value does not", () => {
    for (const tag of ["<invoke/>", '<invoke name="x"/>', "<invoke name='x'/>", "<invoke name=x />", "<invoke />"]) {
      expect(speakableText(`Before. ${tag} After.`)).toBe("Before. After.");
    }
    expect(speakableText(`Before. <invoke name=x/> ${SECRET}`)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });
});

describe("a closing machine tag with no block open", () => {
  test("drops what was said before it, and the message goes on after it", () => {
    expect(speakableText(`One.\n\nTwo ${SECRET}.\n\n</thinking>\n\nThree.`)).toBe(`${READ_ALOUD_START_NOTE}\nThree.`);
    expect(speakableText(`One ${SECRET}</tool_result>Two.`)).toBe(`${READ_ALOUD_START_NOTE}\nTwo.`);
  });

  test("an escaped closer counts, with any entity for its brackets", () => {
    expect(speakableText(`One ${SECRET}. &lt;/think&gt; Two.`)).toBe(`${READ_ALOUD_START_NOTE}\nTwo.`);
    expect(speakableText(`One ${SECRET}. &#60;/think&#62; Two.`)).toBe(`${READ_ALOUD_START_NOTE}\nTwo.`);
  });

  test("a closer in capitals, with a space or a line break before its >", () => {
    expect(speakableText(`One ${SECRET}. </THINK > Two.`)).toBe(`${READ_ALOUD_START_NOTE}\nTwo.`);
    expect(speakableText(`One ${SECRET}. </think\n> Two.`)).toBe(`${READ_ALOUD_START_NOTE}\nTwo.`);
  });

  test("a closer cut off before its > leaves nothing", () => {
    expect(speakableText(`One ${SECRET}. </think`)).toBe(READ_ALOUD_START_NOTE);
  });

  test("a closer after a whole block drops that block's neighbours too", () => {
    expect(speakableText(`Before. <think>a</think> Middle ${SECRET}. </think> After.`)).toBe(`${READ_ALOUD_START_NOTE}\nAfter.`);
  });

  test("every closer of the same message counts: the last one decides", () => {
    expect(speakableText(`A ${SECRET}. </think> B ${SECRET}. </tool_result> C.`)).toBe(`${READ_ALOUD_START_NOTE}\nC.`);
  });

  test("nothing left after the closer is said as the start not read, and the chunks say they were cut", () => {
    expect(speakableText(`${SECRET} </think>`)).toBe(READ_ALOUD_START_NOTE);
    expect(readAloudChunks(`Hello. </think>\nBye.`).truncated).toBe(true);
  });

  test("a closer of an ordinary tag is no closer", () => {
    expect(speakableText("One. </div> Two. </span> Three.")).toBe("One. Two. Three.");
  });
});

describe("a reply that is cut says so", () => {
  test("a tag with no end, a block with no closer and a quoted closer say the rest was not read", () => {
    for (const text of ["Hello. <think>secret", "Hello. <tool_call a=", `Hello. <tool_call>{"a":"</tool_call>"}`, "Hello. <!-- never closed"]) {
      expect(speakableText(text)).toBe(`Hello.\n${READ_ALOUD_CUT_NOTE}`);
      expect(readAloudChunks(text).truncated).toBe(true);
    }
  });

  test("code that names a generic is cut too, and the note says so (it cannot be told from a real block)", () => {
    expect(speakableText("Use Array<Tool> here. More words follow.")).toBe(`Use Array\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText("A Vec<Parameter> is fine. More.")).toBe(`A Vec\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText("Write `<pre>` for a block. More words.")).toBe(`Write\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("a real block that follows a word with no space is dropped, which is why a generic cannot be kept", () => {
    expect(speakableText(`Okay<think>${SECRET} more</think>Done.`)).toBe("Okay Done.");
    expect(speakableText(`Okay<think>${SECRET} more`)).not.toContain(SECRET);
  });

  test("a name followed by @ is an address, not a tag", () => {
    expect(speakableText("Write to <tool-support@example.com> today. More words.")).toBe("Write to <tool-support@example.com> today. More words.");
    expect(stripMachineBlocks("<think@x.com> and <thinking@>")).toBe("<think@x.com> and <thinking@>");
  });

  test("a whole message of blocks says nothing and no note", () => {
    expect(speakableText(`<think>${SECRET}</think>`)).toBe("");
    expect(scanMachineBlocks(`<think>${SECRET}</think>`)).toEqual({ text: "\n", head: false, tail: false, closed: 0 });
  });
});

describe("names", () => {
  const MACHINE = [
    "task-reminder", "antThinking", "toolResult", "toolcall", "FunctionCall", "chain-of-thought", "inner-thoughts", "persisted-output", "bash_output", "command_output", "stdout", "stderr",
    "ToolResult", "TOOL_RESULT", "Tool_Result", "tool-result", "function_call", "functionCalls", "antml:thinking", "mm:think", "redacted_thinking", "tool_use_id", "local-command-caveat", "mention-context",
  ];
  const ORDINARY = ["div", "span", "details", "summary", "output", "toolbar", "tooltip", "thinker", "commander", "button", "section", "code", "kbd", "samp", "textarea", "label", "ul", "bashful", "functional", "reasonable"];

  test("the names the review found, in any case and with the words joined", () => {
    for (const name of MACHINE) {
      expect(machineName(name)).toBe(true);
      expect(speakableText(`Before. <${name}>${SECRET}</${name}> After.`)).toBe("Before. After.");
      expect(speakableText(`Before. <${name.toUpperCase()}>${SECRET}</${name.toUpperCase()}> After.`)).toBe("Before. After.");
    }
  });

  test("ordinary tag names stay out", () => {
    for (const name of ORDINARY) {
      expect(machineName(name)).toBe(false);
      expect(speakableText(`Before <${name}>words</${name}> after.`)).toBe("Before words after.");
    }
  });

  test("a prefix counts only after a colon or an underscore", () => {
    expect(machineName("mm_think")).toBe(true);
    expect(machineName("my-think")).toBe(false);
    expect(machineName("code:analysis")).toBe(false);
    expect(machineName("antml:parameter")).toBe(true);
  });

  test("the tags the transcript hides are never spoken", () => {
    const here = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
    const sources = { "classify.ts": here("../../web/components/conversation/classify.ts"), "conversationProcessor.ts": here("../../web/lib/conversationProcessor.ts") };
    // Tags that are the wire of a message sent to an agent or a person's own paste, not something a machine writes into a reply.
    const NOT_OUTPUT = new Set(["image", "summary", "skill", "name", "path", "context", "scheduled-task", "teammate-message"]);
    const hidden = new Set<string>();
    for (const src of Object.values(sources)) for (const m of src.matchAll(/<\\\/([a-z][\w:-]*)>/g)) hidden.add(m[1]!);
    expect(hidden.has("system-reminder")).toBe(true);
    expect(hidden.has("task-reminder")).toBe(true);
    const unknown = [...hidden].filter((n) => !NOT_OUTPUT.has(n) && !machineName(n));
    // A tag the screen hides and the voice does not know: add it to readAloudBlocks.ts, or to NOT_OUTPUT with the reason.
    expect(unknown).toEqual([]);
    // The tags classify.ts removes as a pair of open and close without a body.
    for (const n of ["command-name", "command-message", "command-args", "antml:invoke", "antml:thinking"]) expect(machineName(n)).toBe(true);
  });
});

describe("markers that are not XML", () => {
  test("Mistral's brackets: a block with its end, a block with none, a closer alone", () => {
    expect(speakableText(`Hi.\n[THINK]${SECRET}[/THINK]\nAnswer.`)).toBe("Hi.\nAnswer.");
    expect(speakableText(`Hi.\n[TOOL_RESULTS]{"a":"${SECRET}"}[/TOOL_RESULTS]\nAnswer.`)).toBe("Hi.\nAnswer.");
    expect(speakableText(`Hi.\n[TOOL_CALLS][{"name":"x","arguments":"${SECRET}"}]`)).toBe(`Hi.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText(`Hi ${SECRET}.\n[/THINK]\nAnswer.`)).toBe(`${READ_ALOUD_START_NOTE}\nAnswer.`);
    expect(speakableText(`Hi.\n[THINK]${SECRET}`)).toBe(`Hi.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("ordinary brackets stay", () => {
    expect(speakableText("See [NOTE] and [TODO] and [think] and [1].")).toBe("See [NOTE] and [TODO] and [think] and [1].");
  });

  test("gpt-oss channels: analysis and commentary end at their end token, the final answer is read", () => {
    const analysis = `<|channel|>analysis<|message|>${SECRET} plan<|end|>`;
    expect(speakableText(`${analysis}<|start|>assistant<|channel|>final<|message|>Answer.<|return|>`)).not.toContain(SECRET);
    expect(speakableText(`${analysis}<|start|>assistant<|channel|>final<|message|>Answer.<|return|>`)).toContain("Answer.");
    expect(speakableText(`<|channel|>commentary to=functions.x<|message|>{"a":"${SECRET}"}<|call|>Done.`)).toBe("Done.");
    expect(speakableText(`Hi. <|channel|>analysis<|message|>${SECRET}`)).toBe(`Hi.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText(`Hi. <｜channel｜>analysis<｜message｜>${SECRET}`)).toBe(`Hi.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("an analysis channel that ends at the next message's start token keeps that token, so the next message is not eaten", () => {
    expect(stripMachineBlocks(`<|channel|>analysis<|message|>${SECRET}<|start|>assistant<|channel|>final<|message|>Answer.`)).toBe("\n<|start|>assistant<|channel|>final<|message|>Answer.");
  });

  test("a channel that is not analysis or commentary is left", () => {
    expect(stripMachineBlocks("<|channel|>final<|message|>Answer.")).toBe("<|channel|>final<|message|>Answer.");
  });

  test("DeepSeek's markers, with the full-width bars and the block-drawing underscore", () => {
    const calls = `<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>x\n\`\`\`json\n{"a":"${SECRET}"}\n\`\`\`<｜tool▁call▁end｜><｜tool▁calls▁end｜>`;
    expect(speakableText(`Hi. ${calls} Answer.`)).toBe("Hi. Answer.");
    expect(speakableText(`Hi. <|tool_outputs_begin|>${SECRET}<|tool_outputs_end|> Answer.`)).toBe("Hi. Answer.");
    expect(speakableText(`Hi. <｜tool▁outputs▁begin｜>${SECRET}`)).toBe(`Hi.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText(`Hi ${SECRET}. <｜tool▁calls▁end｜> Answer.`)).toBe(`${READ_ALOUD_START_NOTE}\nAnswer.`);
  });

  test("a special token of another kind is left as it was", () => {
    expect(stripMachineBlocks("a <|im_start|>user b <｜begin▁of▁sentence｜> c")).toBe("a <|im_start|>user b <｜begin▁of▁sentence｜> c");
  });
});
