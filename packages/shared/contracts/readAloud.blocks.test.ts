// Blocks a machine wrote inside an agent's reply (thinking, tool calls and
// their output) are never said and never sent to the voice. They are removed
// from the whole message before it is cut to length, and one that never closes
// takes everything after it. A reply that only mentions a tag in code is not
// an exception: it loses the words from the tag to its closer (or the rest of
// the reply), and the voice says so.
import { describe, expect, test } from "bun:test";
import { MACHINE_BLOCK_NAMES, READ_ALOUD_CUT_NOTE, READ_ALOUD_INPUT_MAX, speakableText } from "./readAloud";

const F3 = "`".repeat(3);
const open = (n: string, attrs = "") => `<${n}${attrs}>`;
const close = (n: string) => `</${n}>`;

describe("a block the agent wrote around machine text", () => {
  test("a closed block whose closing tag lies past the length cut is not read", () => {
    for (const name of ["thinking", "tool_result"]) {
      const body = "the secret contents ".repeat(Math.ceil(READ_ALOUD_INPUT_MAX / 20) + 100);
      const text = `Intro. ${open(name)}${body}${close(name)} After.`;
      const spoken = speakableText(text);
      expect(spoken).not.toContain("secret");
      expect(spoken).toContain("Intro.");
      expect(spoken).toContain("After.");
    }
  });

  test("an opening tag that never closes drops everything after it", () => {
    for (const name of ["tool_result", "thinking", "tool_call", "function_calls"]) {
      const spoken = speakableText(`Done. ${open(name)}the secret contents\n\nA second paragraph of it.`);
      expect(spoken).toBe(`Done.\n${READ_ALOUD_CUT_NOTE}`);
    }
  });

  test("a short closed tool_call is not read", () => {
    const text = `Checking. ${open("tool_call")}{"command":"cat prod.env"}${close("tool_call")} Done.`;
    expect(speakableText(text)).toBe("Checking. Done.");
  });

  test("every block name agents write is removed, with attributes", () => {
    for (const name of MACHINE_BLOCK_NAMES) {
      const text = `Before. ${open(name, ' id="x" name="y"')}the secret contents${close(name)} After.`;
      expect(speakableText(text)).toBe("Before. After.");
    }
    for (const name of ["think", "reasoning", "function_call", "invoke", "tool_response", "tool_output", "tool_calls", "analysis", "antml:thinking", "command-name", "bash-stdout"]) {
      expect(speakableText(`Before. ${open(name)}the secret${close(name)} After.`)).toBe("Before. After.");
    }
  });

  test("a block inside a block of the same name ends at the outer closing tag", () => {
    const text = `Before. ${open("thinking")}one ${open("thinking")}two${close("thinking")} still secret${close("thinking")} After.`;
    expect(speakableText(text)).toBe("Before. After.");
  });

  test("a closing tag quoted inside the block's JSON or text leaves it unclear where the block ends: the rest is the block's", () => {
    const quoted = `Before. ${open("tool_call")}{"text":"${close("tool_call")} cat prod.env"}${close("tool_call")} After.`;
    expect(speakableText(quoted)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    const ticked = `Before. ${open("thinking")}the tag \`${close("thinking")}\` then the secret${close("thinking")} After.`;
    expect(speakableText(ticked)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    // A closer right after a quote is a quoted one too, so a result that ends in a string takes the rest.
    expect(speakableText(`Before. ${open("tool_result")}"ok"${close("tool_result")} After.`)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("a closing tag that is quoted and has no real closer after it takes the rest, saying less", () => {
    const text = `Before. ${open("tool_call")}{"text":"${close("tool_call")} cat prod.env"}`;
    expect(speakableText(text)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("tags split over lines, in capitals, or with a space before the end are still blocks", () => {
    expect(speakableText(`Before. <tool_call\n  id="1"\n  name="x"\n>the secret</tool_call\n> After.`)).toBe("Before. After.");
    expect(speakableText(`Before. <THINKING>the secret</Thinking> After.`)).toBe("Before. After.");
    expect(speakableText(`Before.\n<Tool_Result>\nthe secret\n</TOOL_RESULT>\nAfter.`)).toBe("Before.\nAfter.");
  });

  test("a self-closing tag holds nothing", () => {
    expect(speakableText(`Before. <invoke name="x"/> After.`)).toBe("Before. After.");
  });

  test("a comment that never closes drops the rest, and a closed one only itself", () => {
    expect(speakableText("Before. <!-- the secret\n\nmore of it")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText("Before. <!-- a note --> After.")).toBe("Before. After.");
  });

  test("a preformatted block or a comment past the cut is removed too", () => {
    const body = "the secret listing ".repeat(Math.ceil(READ_ALOUD_INPUT_MAX / 19) + 100);
    expect(speakableText(`Intro. <pre>${body}</pre> After.`)).not.toContain("secret");
    expect(speakableText(`Intro. <!--${body}--> After.`)).not.toContain("secret");
  });

  test("a very long message is cut after its blocks are removed, and says so", () => {
    const prose = "A plain sentence for the voice. ".repeat(Math.ceil(READ_ALOUD_INPUT_MAX / 30) + 100);
    const text = `${open("thinking")}${"x".repeat(READ_ALOUD_INPUT_MAX * 2)}${close("thinking")} ${prose}`;
    const spoken = speakableText(text);
    expect(spoken).toContain("A plain sentence for the voice.");
    expect(spoken).not.toContain("xxxx");
  });
});

// A tag written anywhere is a tag. There is no exception for a mention in inline code
// or a fence: the one that was tried leaked (readAloud.blocks.fences.test.ts).
describe("a reply that writes a machine tag in code", () => {
  const KEEP = "The rest of the reply is plain prose.";
  test("a closed example in a fence or in inline code is removed, the prose around it stays", () => {
    const fenced = `Use this shape:\n\n${F3}xml\n${open("thinking")}\nreasoning goes here\n${close("thinking")}\n${F3}\n\n${KEEP}`;
    expect(speakableText(fenced)).toBe(`Use this shape:\n${KEEP}`);
    const inline = `Wrap it in ${open("think")}x${close("think")} like so. ${KEEP}`;
    expect(speakableText(inline)).toBe(`Wrap it in like so. ${KEEP}`);
  });

  test("a bare tag in inline code or a fence takes the rest of the reply, saying less", () => {
    expect(speakableText(`Wrap it in \`${open("thinking")}\`. ${KEEP}`)).toBe(`Wrap it in\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText(`Example:\n${F3}\n${open("tool_call")}{"a":1}\n${F3}\n${KEEP}`)).toBe(`Example:\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("a real block next to a mention is removed", () => {
    const text = `Wrap it in \`${open("thinking")}\`. ${open("thinking")}the secret${close("thinking")} ${KEEP}`;
    expect(speakableText(text)).not.toContain("secret");
  });

  test("a code span that holds a whole block does not protect it", () => {
    expect(speakableText(`Look: \`${open("think")}secret${close("think")}\` ${KEEP}`)).not.toContain("secret");
  });

  test("a stray backtick, a fence inside a block, an unclosed fence and an indent protect nothing", () => {
    expect(speakableText(`A lone \` tick. ${open("thinking")}the secret${close("thinking")} After.`)).not.toContain("secret");
    expect(speakableText(`A lone \` tick. ${open("tool_result")}the secret`)).not.toContain("secret");
    const inBlock = `${open("thinking")}\n${F3}\n${close("thinking")}\nProse. ${open("tool_call")}the secret${close("tool_call")}\n${F3}\nMore.`;
    expect(speakableText(inBlock)).not.toContain("secret");
    expect(speakableText(`- ${F3}\n  code\n\nProse. ${open("tool_call")}the secret${close("tool_call")} After.`)).not.toContain("secret");
    expect(speakableText(`Before.\n\n  ${open("thinking")}the secret${close("thinking")}\n\nAfter.`)).not.toContain("secret");
  });
});
