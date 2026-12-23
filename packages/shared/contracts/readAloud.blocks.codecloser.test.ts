// A closing machine tag with no block open means what was before it was inside
// a block that was never opened. Dropping everything before it, as the remover
// first did, also dropped the start of a fence or an inline code span the
// closer sat in, and then the fence's end counted as its start: prose and code
// swapped places and a command was read. The remover now leaves a mark where
// the closer was (CLOSER_MARK) and drops nothing, and the line walk of
// speakableText, which knows where code is, drops what is before a mark that
// is not in code. These rows are what the person hears.
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE as CUT, READ_ALOUD_INPUT_MAX, READ_ALOUD_START_NOTE as START, readAloudChunks, speakableText } from "./readAloud";
import { CLOSER_MARK, lastRealMark, machineName, stripMachineBlocks } from "./readAloudBlocks";

const S = "ZEBRA";
const F = "```";
const CLOSERS = ["</think>", "</tool_result>", "<|end|>", "<|call|>", "<|return|>", "<tool_call|>", "<channel|>", "◁/think▷", "[/THINK]", "</｜DSML｜parameter>", "<|END_THINKING|>", "<|end_of_thought|>", "<｜tool▁calls▁end｜>", "<|/tool_call|>", "<ctrl95>", "</function>", "&lt;/think&gt;"];

// A closer in a fence is a mention only as a string (a quote or a backtick before it, a quote, a backtick or a backslash after it). A bare one cannot be told from the closer a reasoning ended with when it left a fence open, so nothing is read and the voice says so.
const Q = (c: string) => `const s = "${c}";`;

describe("a closer in code is a mention", () => {
  test("a fence that holds one as a string, prose, then a fence with a command: the prose is read, the command is not", () => {
    expect(speakableText(`${F}\n${Q("</think>")}\n${F}\n\nThen run it.\n\n${F}sh\nexport DB_PASSWORD=${S}\n${F}\n`)).toBe("Then run it.");
  });
  test("a span that holds one, then a second span with a command", () => {
    const cmd = "curl -H 'X-Trace: ZEBRA1234' https://api.example.com/v1/things -d '{\"a\":1}'";
    expect(speakableText(`Close with \`</think>\` then run \`${cmd}\` now.`)).toBe("Close with then run now.");
    expect(speakableText("Use ``</think>`` here.")).toBe("Use here.");
  });
  test("a fence that holds only one as a string, then prose: the prose is read", () => {
    expect(speakableText(`${F}\n${Q("</think>")}\n${F}\n\nProse after.`)).toBe("Prose after.");
    expect(speakableText(`${F}\n'[/THINK]'\n${F}\n\nAfter the block.`)).toBe("After the block.");
  });
  test("a bare closer in a fence: nothing before or after it is read, and the voice says so", () => {
    expect(speakableText(`${F}\n</think>\n${F}\n\nProse after.`)).toBe(CUT);
    expect(speakableText(`Plan ${S}.\n${F}\nls\n</think>\nRun this: ${F}bash\nnpm i\n${F}\nDone.`)).toBe(START);
    // A run that ends a list item pairs with nothing in the next item: the closer is outside any fence, and what follows it is the answer.
    expect(speakableText(`- [ ] Plan ${S} ${F}\nls\n</think>\n- run ${F}bash\nnpm i\n${F}\nDone.`)).toBe(`${START}\nrun\nDone.`);
  });
  test("every form of closer, in a fence as a string and in backticks", () => {
    for (const c of CLOSERS) {
      expect(speakableText(`${F}\n${Q(c)}\n${F}\n\nProse after.\n\n${F}\nrun ${S}\n${F}`)).toBe("Prose after.");
      expect(speakableText(`${F}\n${c}\n${F}\n\nProse after.\n\n${F}\nrun ${S}\n${F}`)).not.toContain(S);
      expect(speakableText(`Use \`${c}\` first.\n\nThen \`a\` is done.`)).not.toContain(START);
      expect(speakableText(`Use \`${c}\` first. Then done.`)).toBe("Use first. Then done.");
    }
  });
  test("a ~~~ fence, a longer fence, an indented fence, a fence in a quote and in a list item", () => {
    expect(speakableText(`~~~\n${Q("</think>")}\n~~~\n\nProse after.\n\n${F}\ncmd ${S}\n${F}`)).toBe("Prose after.");
    expect(speakableText(`${"`".repeat(4)}\n${Q("</think>")}\n${"`".repeat(4)}\n\nProse after.`)).toBe("Prose after.");
    expect(speakableText(`1. item\n\n   ${F}\n   ${Q("</think>")}\n   ${F}\n\nProse after.`)).toBe("1. item.\nProse after.");
    expect(speakableText(`> ${F}\n> ${Q("</think>")}\n> ${F}\n\nProse after.`)).toBe("Prose after.");
    expect(speakableText(`- item\n  ${F}\n  '[/THINK]'\n  ${F}\n- next`)).toBe("item.\nnext.");
  });
  test("a string is a mention in a fence that never closes too, a bare closer there is not", () => {
    expect(speakableText(`Use this:\n${F}\n${Q("</think>")}\nmore code`)).toBe(`Use this:`);
    expect(speakableText(`Plan ${S}\n${F}\nls\n</think>`)).toBe(START);
  });
  test("a string with another closer on its line, or two marks side by side, is not a string", () => {
    expect(speakableText(`Plan ${S}.\n${F}\nx = "</think>" </think>\n${F}\nDone words here.`)).toBe(START);
    expect(speakableText(`Plan ${S}.\n${F}\nx = "</think></think>"\n${F}\nDone words here.`)).toBe(START);
  });
});

describe("a closer that is real", () => {
  test("drops everything before it, a fence in the reasoning included", () => {
    expect(speakableText(`plan ${S}\n${F}bash\nls ${S}\n${F}\nmore ${S}\n</think>\nAnswer.`)).toBe(`${START}\nAnswer.`);
  });
  test("a fence in the reasoning that is not closed: nothing before the closer is read, and less is read", () => {
    expect(speakableText(`plan ${S}\n${F}bash\nls ${S}\nmore ${S}\n</think>\nAnswer.`)).toBe(START);
  });
  test("closers in both places at once, and several closers", () => {
    expect(speakableText(`Mention \`</think>\` here. ${S} reasoning\n${F}\n"</think>"\n${F}\n</think>\nAnswer.`)).toBe(`${START}\nAnswer.`);
    expect(speakableText(`a ${S} </think> b ${S} </think> c ${S} </think> Answer.`)).toBe(`${START}\nAnswer.`);
  });
  test("in a quote, in a list item, with a stray backtick before it", () => {
    expect(speakableText(`> reasoning ${S}\n> </think>\nAnswer.`)).toBe(`${START}\nAnswer.`);
    expect(speakableText(`- reasoning ${S} </think> Answer item\n- Next.`)).toBe(`${START}\nAnswer item\nNext.`);
    // a lone backtick in the paragraph: which side is code is unknown, so the rest of it is not read
    expect(speakableText(`x ${S} \`</think> real answer`)).toBe(START);
  });
  test("the words after it are read whatever their indent", () => {
    expect(speakableText(`reason ${S}</think>      Answer words here.`)).toBe(`${START}\nAnswer words here.`);
  });
  test("a closer cut off by the end of the message, and one alone", () => {
    expect(speakableText(`Hi ${S} </think`)).toBe(START);
    expect(speakableText("</think>")).toBe("");
  });
  test("a closer past the length cut drops what is before it, unless it is in a span", () => {
    const reasoning = "plan words ".repeat(Math.ceil(READ_ALOUD_INPUT_MAX / 11) + 200);
    expect(speakableText(`${reasoning}\n</think>\nAnswer.`)).toBe(START);
    const said = speakableText(`${reasoning}\nClose it with \`</think>\` later.`);
    expect(said).toStartWith("plan words");
    expect(said).toEndWith(CUT);
  });
});

describe("the mark", () => {
  test("stands where the closer was and drops nothing before it", () => {
    expect(stripMachineBlocks("a </think> b")).toBe(`a ${CLOSER_MARK} b`);
    expect(stripMachineBlocks("a </think> b [/THINK] c")).toBe(`a ${CLOSER_MARK} b ${CLOSER_MARK} c`);
  });
  test("a reply cannot hold one: it is taken out of the input, and none reaches the voice", () => {
    expect(speakableText(`Hi ${CLOSER_MARK} there.`)).toBe("Hi there.");
    expect(stripMachineBlocks(`Hi ${CLOSER_MARK} there.`)).toBe("Hi  there.");
    for (const text of [`${F}\n</think>\n${F}\nProse.`, `a ${S} </think> b`, `x\n${F}\ny\n</think>`, "Use `</think>` and `[/THINK]` here."]) {
      expect(speakableText(text)).not.toContain(CLOSER_MARK);
      expect(readAloudChunks(text).chunks.join("")).not.toContain(CLOSER_MARK);
    }
  });
  test("lastRealMark: a mark is a mention only when it stands alone in its own span", () => {
    const m = CLOSER_MARK;
    expect(lastRealMark(`a \`${m}\` b`)).toBe(-1);
    expect(lastRealMark(`a \`\` ${m} \`\` b`)).toBe(-1);
    expect(lastRealMark(`a ${m} b \`${m}\``)).toBe(2);
    expect(lastRealMark(`\`${m}\` b ${m}`)).toBe(6);
    expect(lastRealMark(`a \`${m} b`)).toBe(3);
    expect(lastRealMark(`\`cat ${m}\``)).toBe(5);
    expect(lastRealMark(`\` ${m}\`\``)).toBe(2);
    expect(lastRealMark("no mark")).toBe(-1);
  });
});

describe("a tag name too long to be a machine's", () => {
  const long = `${"a_".repeat(40)}x`;
  test("is not a name, and is dropped all the same: its opener takes the rest, its closer is a closer", () => {
    expect(machineName(long)).toBe(false);
    expect(speakableText(`Hi. <${long}>${S}</${long}> After.`)).toBe(`Hi.\n${CUT}`);
    expect(speakableText(`${S} </${long}> After.`)).toBe(`${START}\nAfter.`);
  });
});
