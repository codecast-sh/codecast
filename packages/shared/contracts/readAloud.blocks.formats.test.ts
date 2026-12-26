// The formats the block remover (readAloudBlocks.ts, readAloudTokens.ts) covers,
// one row each with what is said. An independent review found a format at a
// time (DeepSeek's DSML, `<function=bash>`, Kimi's markers, every bar token of
// gpt-oss, Gemma, Cohere, Phi and Llama, Cursor's transcript lines), so the
// rows are the review's table, and the tests that follow pin what the first
// version of each rule left open. Any marker that is not here is read as the
// text it is: that is the accepted limit.
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE as CUT, READ_ALOUD_START_NOTE as START, speakableText } from "./readAloud";
import { MACHINE_BLOCK_NAMES, machineName, machinePatternCount, scanMachineBlocks } from "./readAloudBlocks";

const S = "ZEBRA";
const F = "```";

/** A reply with a machine block in it, and what is said of it. */
const ROWS: Array<[name: string, text: string, said: string]> = [
  // DeepSeek's DSML, the bars of either width, doubled or not.
  ["dsml function_calls", `Let me check.\n\n<｜DSML｜function_calls>\n<｜DSML｜invoke name="bash">\n<｜DSML｜parameter name="command" string="true">cat ${S}</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>`, "Let me check."],
  ["dsml tool_calls", `Let me check.\n\n<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">cat ${S}</｜DSML｜invoke>\n</｜DSML｜tool_calls>\nDone.`, "Let me check.\nDone."],
  ["dsml ascii bars", `Hi.\n<|DSML|invoke name="bash">\n<|DSML|parameter name="command">cat ${S}</|DSML|parameter>\n</|DSML|invoke>`, "Hi."],
  ["dsml doubled bars", `Hi. <｜｜DSML｜｜invoke name="bash">${S}</｜｜DSML｜｜invoke> Done.`, "Hi. Done."],
  ["dsml closer alone", `${S} output</｜DSML｜parameter>\nDone.`, `${START}\nDone.`],
  ["dsml unclosed", `Hi.\n<｜DSML｜invoke name="bash">\n${S}`, `Hi.\n${CUT}`],
  ["dsml escaped", `Hi. &lt;｜DSML｜invoke name="bash"&gt;${S}&lt;/｜DSML｜invoke&gt; Done.`, "Hi. Done."],
  // `=` after the name (Qwen3-Coder, Llama).
  ["qwen unclosed", `Let me look.\n\n<function=bash>\n<parameter=command>\ncat ${S}`, `Let me look.\n${CUT}`],
  ["qwen closed", `Let me look.\n<function=bash>\n<parameter=command>\ncat ${S}\n</parameter>\n</function>\nDone.`, "Let me look.\nDone."],
  ["qwen leftover closer", `Let me look.\n\n<function=bash>\n<parameter=command>\ncat ${S}\n</parameter>\n</function>\n</tool_call>`, START],
  ["qwen nested", `Hi. <function=a>${S}<function=b>${S}</function>${S}</function> After.`, "Hi. After."],
  ["qwen escaped", `Hi. &lt;function=bash&gt;${S}`, `Hi.\n${CUT}`],
  ["llama function", `Hi. <function=bash>{"command":"${S}"}`, `Hi.\n${CUT}`],
  // Kimi, Cursor, Gemini, gpt-oss with its markers stripped.
  ["kimi think", `◁think▷${S} plan◁/think▷Answer.`, "Answer."],
  ["kimi closer alone", `${S} plan◁/think▷Answer.`, `${START}\nAnswer.`],
  ["kimi unclosed", `Hi.◁think▷${S}`, `Hi.\n${CUT}`],
  ["kimi k2 sections", `Hi.<|tool_calls_section_begin|><|tool_call_begin|>functions.bash:0<|tool_call_argument_begin|>{"command":"${S}"}<|tool_call_end|><|tool_calls_section_end|>`, "Hi."],
  ["kimi argument only", `Hi. functions.bash:0<|tool_call_argument_begin|>{"command":"${S}"}`, `Hi. functions.bash:0\n${CUT}`],
  ["cursor tool call and result", `Let me see.\n[Tool call] Shell\n  command: cat ${S}\n[Tool result] Shell\n${S}`, `Let me see.\n${CUT}`],
  ["cursor tool call takes its indented lines", `Let me see.\n[Tool call] Shell\n  command: ${S}\n\n  cwd: ${S}\nThen I read the result.`, "Let me see.\nThen I read the result."],
  ["cursor thinking", `[Thinking] I should run ${S}\nand then\nAnswer.`, CUT],
  ["cursor mid-line is prose", `The [Thinking] label is shown in grey.`, "The [Thinking] label is shown in grey."],
  ["gemini thought", `<ctrl94>thought\n${S} plan<ctrl95>Answer.`, "Answer."],
  ["stripped gpt-oss", `analysisThe user wants ${S}. We should run it.assistantfinalDone.`, `${START}\nDone.`],
  ["stripped gpt-oss with no final", `analysisThe user wants ${S}.`, CUT],
  ["analysis as a word is prose", "analysis of the results shows a gain.", "analysis of the results shows a gain."],
  // gpt-oss (harmony): channels, function messages, ends.
  ["harmony channel", `<|channel|>analysis<|message|>${S}<|end|><|start|>assistant<|channel|>final<|message|>Done.<|return|>`, "<|start|>assistant<|channel|>final<|message|>Done.<|return|>"],
  ["harmony commentary", `Hi.<|channel|>commentary to=functions.bash<|constrain|>json<|message|>{"c":"${S}"}<|call|>`, "Hi."],
  ["harmony quoted end", `<|channel|>analysis<|message|>The token \`<|end|>\` closes it, ${S} plan<|end|><|start|>assistant<|channel|>final<|message|>Done.`, CUT],
  ["harmony end alone", `${S} we should run ls<|end|><|start|>assistant<|channel|>final<|message|>Done.`, `${START}\n<|start|>assistant<|channel|>final<|message|>Done.`],
  ["harmony message alone", `<|message|>${S} we should run ls<|end|>Done.`, `${START}\nDone.`],
  ["harmony tool role", `Hi.<|start|>functions.bash to=assistant<|message|>${S}<|end|>`, "Hi."],
  ["harmony to a function", `Hi.<|start|>assistant to=functions.bash<|constrain|>json<|message|>{"cmd":"${S}"}<|call|>`, "Hi."],
  ["harmony escaped", `Hi. &lt;|channel|&gt;analysis&lt;|message|&gt;${S}&lt;|end|&gt; Done.`, "Hi. Done."],
  ["harmony start ends the block", `Hi.<|channel|>analysis<|message|>${S}<|start|>functions.bash to=assistant<|message|>${S}<|end|>Done.`, "Hi. Done."],
  // Other vendors' bar tokens.
  ["deepseek outputs escaped", `Hi. &lt;｜tool▁outputs▁begin｜&gt;${S}`, `Hi.\n${CUT}`],
  ["deepseek results", `Hi. <｜tool▁results▁begin｜>${S}<｜tool▁results▁end｜> Done.`, "Hi. Done."],
  ["deepseek outputs", `Hi. <｜tool▁outputs▁begin｜><｜tool▁output▁begin｜>${S}<｜tool▁output▁end｜><｜tool▁outputs▁end｜> Done.`, "Hi. Done."],
  ["gemma call", `Hi.<|tool_call>call:bash{command:<|"|>${S}<|"|>}<tool_call|>`, "Hi."],
  ["gemma thought", `<|channel>thought\n${S} plan<channel|>Answer.`, "Answer."],
  ["gemma response", `Hi.<|tool_response>response:bash{out:${S}}<tool_response|>`, "Hi."],
  ["phi tool call", `<|tool_call|>[{"name":"bash","arguments":{"c":"${S}"}}]<|/tool_call|>`, ""],
  ["cohere thinking", `<|START_THINKING|>${S}<|END_THINKING|>Answer.`, "Answer."],
  ["open thought", `<|begin_of_thought|>${S}<|end_of_thought|>Answer.`, "Answer."],
  ["python tag", `<|python_tag|>{"name":"bash","parameters":{"c":"${S}"}}`, CUT],
  ["nested tokens count", `Hi.<|START_THINKING|>a<|START_THINKING|>b<|END_THINKING|>${S}<|END_THINKING|> After.`, "Hi. After."],
  ["closer after a quote is unclear", `<|tool_call>x"<tool_call|>${S}`, CUT],
  ["other bar tokens are text", "a <| b and <|im_start|>user", "a <| b and <|im_start|>user"],
  // Closers with no opener: Ashot's three forms, as captured.
  ["reasoning answer with no opener", `The user wants ${S}. I should say so.\n</think>\n\nAnswer here.`, `${START}\nAnswer here.`],
  ["tool_result that mentions its closer", `<tool_result>\n  40\t body\n  41\t</tool_result>\n  42\t${S}\n</tool_result>\nDone.`, `${START}\nDone.`],
  ["crossed tags", `Hi.\n<thinking>plan ${S}\n<tool_call>x\n</thinking>\nmore ${S}\n</tool_call>\nAfter.`, `${START}\nAfter.`],
  // Escapes and invisible characters.
  ["zero-width space in the opener", `Hi. <\u200Bthink>${S}</think> Done.`, "Hi. Done."],
  ["zero-width space in the closer", `Hi. <think\u200B>${S}</think\u200B> Done.`, "Hi. Done."],
  ["space after the slash", `Hi. <think>${S}</ think> Done.`, "Hi. Done."],
  ["space after the slash with no opener", `Hi ${S}. </ think> Done.`, `${START}\nDone.`],
  ["twice escaped", `Hi. &amp;amp;lt;think&amp;amp;gt;${S}`, `Hi.\n${CUT}`],
  ["json escaped", `Hi. \\u003cthink\\u003e${S} the customer churned last week\\u003c/think\\u003e Done.`, "Hi. Done."],
  ["json escaped, no opener", `${S} the customer churned last week\\u003c/think\\u003e Done.`, `${START}\nDone.`],
  ["backslash escaped", `Hi. \\<think\\>${S}\\</think\\> Done.`, `Hi. \\\n${CUT}`],
  // Mistral's brackets.
  ["mistral think", `[THINK]${S}[/THINK]Answer.`, "Answer."],
  ["mistral tool calls", `Hi.[TOOL_CALLS]bash[ARGS]{"c":"${S}"}`, `Hi.\n${CUT}`],
  ["args without tool calls are prose", `Usage is foo [OPTIONS] [ARGS] and ${S} words.`, `Usage is foo [OPTIONS] [ARGS] and ${S} words.`],
  ["args in prose", "Run `cast run [OPTIONS] [ARGS]` to start. Then the rest.", "Run cast run [OPTIONS] [ARGS] to start. Then the rest."],
  ["bracketed reasoning is a block", `Hi. [REASONING]${S} the customer churned last week[/REASONING] Done.`, "Hi. Done."],
  ["scratchpad in brackets is a block", `Hi. [SCRATCHPAD]${S} the customer churned[/SCRATCHPAD] Done.`, "Hi. Done."],
  ["mm_thought is a block", `Hi. <mm_thought>${S} the customer churned last week</mm_thought> Done.`, "Hi. Done."],
  ["reflection is a block", `Hi. <reflection>${S} the customer churned last week</reflection> Done.`, "Hi. Done."],
  ["a reflection that is cut off says so", `Hi. <reflection>${S} the customer churned`, `Hi.\n${CUT}`],
  ["reasoning in prose", "Set [REASONING] to high in the config. Then more words.", "Set [REASONING] to high in the config. Then more words."],
  ["nested brackets count", `Hi. [THINK]a [THINK]b[/THINK] ${S}[/THINK] After.`, "Hi. After."],
  ["bracket closer after a quote", `Hi. [TOOL_RESULT]{"a":"[/TOOL_RESULT] ${S}"}`, `Hi.\n${CUT}`],
  ["bracket closer alone", `${S} [/TOOL_RESULT] After.`, `${START}\nAfter.`],
];

describe("formats of machine blocks", () => {
  for (const [name, text, said] of ROWS) {
    test(name, () => {
      expect(speakableText(text)).toBe(said);
    });
  }

  test("every row that holds the secret says none of it", () => {
    for (const [name, text] of ROWS) {
      if (name === "cursor mid-line is prose" || name === "analysis as a word is prose" || name === "other bar tokens are text" || name === "args without tool calls are prose") continue;
      expect(`${name}: ${speakableText(text)}`).not.toContain(S);
    }
  });
});

describe("names", () => {
  const NAMES = [
    "antThinking", "ant-thinking", "ToolCall", "ToolResult", "toolcall", "functioncall", "tool.call", "tool_use", "tool-result", "TOOL_RESULT", "function_calls", "FunctionCall",
    "antml:thinking", "antml:invoke", "antml:parameter", "minimax:tool_call", "redacted_thinking", "user-prompt-submit-hook", "new-diagnostics", "environment_context",
    "oai-mem-citation", "citation_entries", "arg_key", "arg_value", "task_result", "subagent_notification", "command-name", "bash-stdout", "local-command-stdout",
  ];
  test("each is a tag whose block is dropped", () => {
    for (const n of NAMES) {
      expect(speakableText(`Before. <${n}>${S}</${n}> After.`)).toBe("Before. After.");
      expect(speakableText(`Before. <${n.toUpperCase()}>${S}</${n.toUpperCase()}> After.`)).toBe("Before. After.");
    }
  });
  test("every first word of a family makes a name with another word", () => {
    for (const w of ["tool", "tools", "function", "functions", "think", "thinking", "thought", "thoughts", "reason", "reasoning", "invoke", "parameter", "scratchpad", "redacted", "antml", "analysis"]) {
      for (const sep of ["_", "-", ":", "."]) {
        expect(machineName(`${w}${sep}x`)).toBe(true);
        expect(speakableText(`Before. <${w}${sep}x>${S}</${w}${sep}x> After.`)).toBe("Before. After.");
      }
    }
  });
  test("every exact name is a name", () => {
    for (const n of MACHINE_BLOCK_NAMES) expect(machineName(n)).toBe(true);
  });
  test("command-*, bash-* and local-command-* are names, a bare one and the near misses are not", () => {
    for (const n of ["command-foo", "command_x", "bash-anything", "bash:x", "local-command-x"]) expect(machineName(n)).toBe(true);
    for (const n of ["command", "bash", "local-command", "commander", "toolbar", "tooltip", "thinker", "output", "details", "summary", "div", "span"]) expect(machineName(n)).toBe(false);
  });
  test("a tag with a machine name and `=`, `\\` or a bar after it is one; an address is not", () => {
    expect(speakableText(`Before. <parameter=content>${S}</parameter> After.`)).toBe("Before. After.");
    expect(speakableText("Write to <tool-support@example.com> please.")).toBe("Write to <tool-support@example.com> please.");
  });
  test("a name over 64 characters is none", () => {
    expect(machineName(`tool_${"a_".repeat(40)}`)).toBe(false);
    expect(machineName(`tool_${"a".repeat(40)}`)).toBe(true);
  });
});

describe("a tag that is cut off, or whose end is unclear", () => {
  test("an inner tag cut off inside a block takes the rest", () => {
    expect(speakableText(`Hi. <think>a <tool_call b="</think> ${S}`)).toBe(`Hi.\n${CUT}`);
  });
  test("a tag cut off by the end of the message says the rest was not read, whatever it ends in", () => {
    expect(speakableText("Hi. <think \n")).toBe(`Hi.\n${CUT}`);
  });
  test("a `<` inside a tag outside quotes ends nothing: the tag is cut off", () => {
    expect(speakableText(`Hi. <tool_call a <b>${S}</tool_call> After.`)).toBe(`Hi.\n${CUT}`);
    expect(speakableText(`Hi. <tool_call a="<b>">${S}</tool_call> After.`)).toBe("Hi. After.");
  });
  test("escaped quotes in an attribute hold a `>`", () => {
    expect(speakableText(`Hi. &lt;tool_call a=&quot;x &gt; y&quot;&gt;${S}&lt;/tool_call&gt; After.`)).toBe("Hi. After.");
    expect(speakableText(`Hi. &lt;tool_call a=&apos;x &gt; y&apos;&gt;${S}&lt;/tool_call&gt; After.`)).toBe("Hi. After.");
  });
  test("a closer after a quote, a backtick or a backslash is in the block's own text", () => {
    for (const c of ['"', "'", "`", "\\"]) expect(speakableText(`Hi. <tool_result>a${c}</tool_result> ${S}`)).toBe(`Hi.\n${CUT}`);
  });
});

describe("the patterns kept by name", () => {
  test("a message with a thousand different names holds a bounded number of them", () => {
    const text = Array.from({ length: 1000 }, (_, i) => `<tool_${i}>${S}</tool_${i}>`).join(" ");
    expect(speakableText(text)).toBe("");
    expect(machinePatternCount()).toBeLessThanOrEqual(200);
  });
});

describe("what is said of what was dropped", () => {
  test("nothing is said when only blanks were dropped", () => {
    expect(scanMachineBlocks("Hi.\n<think>")).toMatchObject({ head: false, tail: false });
    expect(speakableText("  \n</think>\nHi.")).toBe("Hi.");
    expect(speakableText("Hi.\n<tool_call>\n\n")).toBe("Hi.");
    expect(speakableText("\n</think>\nHi.")).toBe("Hi.");
  });
  test("words dropped from the start or the end are said", () => {
    expect(speakableText(`${S}</think>Hi.`)).toBe(`${START}\nHi.`);
    expect(speakableText(`Hi.<think>${S}`)).toBe(`Hi.\n${CUT}`);
    expect(speakableText("Hi.<think")).toBe(`Hi.\n${CUT}`);
    expect(scanMachineBlocks(`Hi.<think>${S}`)).toMatchObject({ head: false, tail: true });
  });
});

describe("a fence that runs to the end of the reply", () => {
  test("says the rest was not read when words follow a blank line inside it", () => {
    expect(speakableText(`Run this:\n\n${F}bash\nls\n\nThen restart the server.\n\nThat is all.`)).toBe(`Run this:\n${CUT}`);
  });
  test("a nested fence that closes the outer one early, then one that never closes, says it", () => {
    const text = `Add this:\n\n${F}markdown\n## Setup\n${F}bash\nnpm i\n${F}\nThen run it.\n${F}\n\nImportant: back it up first.\n\nTell me when done.`;
    expect(speakableText(text)).toBe(`Add this:\nThen run it.\n${CUT}`);
  });
  test("code with no blank line, left open, is code and says nothing", () => {
    expect(speakableText(`Here:\n${F}ts\nconst x = 1;\nmore code`)).toBe("Here:");
  });
});

describe("an insight box", () => {
  const RULE = "─".repeat(20);
  test("with its own rule is cut through the rule", () => {
    expect(speakableText(`Before.\n\n\`★ Insight ${RULE}\`\nOne.\nTwo.\n\`${RULE}\`\n\nAfter.`)).toBe("Before.\nAfter.");
  });
  test("with no rule in its paragraph ends at its paragraph, and a rule further down is not its own", () => {
    expect(speakableText(`★ Insight ${RULE}\nBody.\n\nLots of reply.\n\n${RULE}\nAfter.`)).toBe("Lots of reply.\nAfter.");
  });
  test("a box at the end with no blank line after it is cut to the end", () => {
    expect(speakableText(`Before.\n\n★ Insight ${RULE}\nBody.`)).toBe("Before.");
  });
  test("a sentence that mentions the header is prose", () => {
    expect(speakableText("Say ★ Insight in a box.\n\nNext.")).toBe("Say Insight in a box.\nNext.");
    expect(speakableText("★ Insight about x\nBody.")).toBe("Insight about x Body.");
  });
});
