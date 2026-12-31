// Blocks a machine wrote are removed wherever their tag sits. Block removal
// knows nothing of code fences: two readings of a fence that disagreed let tool
// output and reasoning through, and the fix is that nothing between a machine
// tag and its end is ever in the output (see readAloudBlocks.ts).
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE, speakableText } from "./readAloud";
import { CLOSER_MARK, machineName, stripMachineBlocks } from "./readAloudBlocks";

const F = "`".repeat(3);

/** The four replies that leaked in review (each posted tool output or reasoning), as they are written. */
export const LEAKING_ROWS: Array<{ name: string; text: string; secret: string }> = [
  { name: "an inline triple-backtick span, a tool_result block, then a code block", secret: "ZEBRA", text: `${F}x${F} npm test passes.\n<tool_result>\nZEBRA customer row\n</tool_result>\nOutput:\n${F}\ncode\n${F}\nDone.` },
  { name: "words and a fence on one line, a thinking block, then another code block", secret: "ZEBRA", text: `Run: ${F}sh\nls\n${F}\n<thinking>The ZEBRA plan</thinking>\n${F}\nmore\n${F}\nDone.` },
  { name: "an unclosed fence in a quote, a thinking block, then another code block", secret: "ZEBRA", text: `> ${F}\n> code\n<thinking>The ZEBRA plan</thinking>\n${F}\nmore\n${F}\nDone.` },
  { name: "a fence holding a tool_result that holds a bare fence", secret: "ZEBRA", text: `Output:\n${F}\n<tool_result>\nZEBRA value\n${F}\nmore\n${F}\n</tool_result>\n${F}\nDone.` },
];

describe("blocks inside, around and between code fences", () => {
  for (const row of LEAKING_ROWS) {
    test(row.name, () => {
      expect(speakableText(row.text)).not.toContain(row.secret);
      expect(stripMachineBlocks(row.text)).not.toContain(row.secret);
    });
  }

  test("a closed block is removed from inside a closed fence, and the prose around stays", () => {
    const text = `Before.\n${F}xml\n<tool_result>ZEBRA</tool_result>\n${F}\nAfter.`;
    expect(speakableText(text)).toBe("Before.\nAfter.");
  });
});

describe("older ways in", () => {
  test("a quoted attribute may hold < and >", () => {
    expect(speakableText(`Before. <tool_call args="cat < prod.env">ZEBRA</tool_call> After.`)).toBe("Before. After.");
    expect(speakableText(`Before. <tool_call a='x > y' b="<z>">ZEBRA</tool_call> After.`)).toBe("Before. After.");
  });

  test("an opening tag cut off before its end takes the rest, with or without an open quote", () => {
    expect(speakableText(`Before. <tool_call args=ZEBRA`)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText(`Before. <tool_call args="ZEBRA`)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText(`Before. <thinking\n\nZEBRA more.\n\nAnd more.`)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText(`Before. <think a='ZEBRA> still the tag</think> After.`)).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("names are matched by family: with - or _ parts, plural, a prefix, in any case", () => {
    for (const name of [
      "function_result", "function_response", "tool-call", "tool-result", "tool_outputs", "tool_code", "redacted_thinking", "scratchpad", "mm:think", "mm_think",
      "Tool_Result", "FUNCTION_CALLS", "thoughts", "reasoning", "reason", "invoke", "parameter", "antml:invoke", "antml:parameter", "system-reminder", "system_reminder",
      "command-name", "command-message", "local-command-stdout", "bash-input", "task-notification", "analysis", "redacted-thinking", "tools", "thinking",
    ]) {
      expect(machineName(name)).toBe(true);
      expect(speakableText(`Before. <${name}>ZEBRA</${name}> After.`)).toBe("Before. After.");
    }
  });

  test("ordinary tags and words that only begin like a family are left alone", () => {
    for (const name of ["div", "span", "br", "p", "a", "code", "string", "T", "tooltip", "toolbar", "thinker", "reasonable", "functional", "commander", "system", "task", "bash", "command", "local", "redactedx"]) {
      expect(machineName(name)).toBe(false);
    }
    const prose = "Use Array<string> or <div class=\"a\">text</div> and a < b, c > d.<br/> Done.";
    expect(stripMachineBlocks(prose)).toBe(prose);
  });

  test("HTML-escaped tags are tags, with their contents", () => {
    expect(speakableText("Before. &lt;thinking&gt;ZEBRA&lt;/thinking&gt; After.")).toBe("Before. After.");
    expect(speakableText("Before. &#60;tool_result&#62;ZEBRA&#60;/tool_result&#62; After.")).toBe("Before. After.");
    expect(speakableText("Before. &#x3c;tool_call&#x3E;ZEBRA&#X3C;/tool_call&#x3e; After.")).toBe("Before. After.");
    expect(speakableText("Before. &amp;lt;think&amp;gt;ZEBRA&amp;lt;/think&amp;gt; After.")).toBe("Before. After.");
    expect(speakableText("Before. &lt;tool_call args=&quot;a &gt; b&quot;&gt;ZEBRA&lt;/tool_call&gt; After.")).toBe("Before. After.");
    expect(speakableText("Before. &lt;thinking&gt;ZEBRA and no end")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText("Before. &lt;thinking")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("an escaped closer inside a plain block, or a plain one inside an escaped block, leaves it unclear where it ends: the rest is the block's", () => {
    expect(speakableText("Before. <thinking>A &lt;/thinking&gt; ZEBRA</thinking> After.")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText("Before. &lt;thinking&gt;A </thinking> ZEBRA &lt;/thinking&gt; After.")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText("Before. <thinking>A &lt;/thinking&gt; ZEBRA")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("a tag with another tag starting inside it, outside quotes, is a tag cut off", () => {
    expect(speakableText("Before. <tool_call a=ZEBRA <br/> After.")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText("Before. <tool_call a=ZEBRA <tool_call/> After.")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("plain text with entities reads as it did", () => {
    expect(speakableText("Use a &lt; b &amp;&amp; c &gt; d here.")).toBe(speakableText("Use a < b && c > d here.").replace(/&lt;/g, "<"));
  });

  test("blocks of one name inside each other, a nested pre included, end at the outer closer", () => {
    expect(speakableText("Before. <pre>one <pre>two</pre> ZEBRA</pre> After.")).toBe("Before. After.");
    expect(speakableText("Before. <think>one <think>two</think> ZEBRA</think> After.")).toBe("Before. After.");
    expect(speakableText("Before. <pre>one <pre>two</pre> ZEBRA")).toBe(`Before.\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("a mention in inline code is a tag too, the exception that leaked is gone", () => {
    expect(speakableText("x`<thinking>`ZEBRA</thinking> After.")).toBe("x After.");
    expect(speakableText("Use ``<thinking>``ZEBRA</thinking> After.")).toBe("Use After.");
    expect(speakableText("Look: `<think>` ZEBRA")).toBe(`Look:\n${READ_ALOUD_CUT_NOTE}`);
    expect(speakableText("`code`<thinking>`ZEBRA`</thinking> After.")).not.toContain("ZEBRA");
  });
});

// ── A seeded generator of replies ────────────────────────────────────────────

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = [
  "thinking", "think", "thought", "reasoning", "scratchpad", "redacted_thinking", "tool_call", "tool_calls", "tool_result", "tool-result", "tool_outputs", "tool_code",
  "function_calls", "function_results", "function_response", "invoke", "parameter", "mm:think", "antml:invoke", "Tool_Result", "THINKING", "command-name", "local-command-stdout",
  "bash-stdout", "system-reminder", "task-notification", "analysis", "pre",
  "task-reminder", "antThinking", "toolResult", "toolcall", "FunctionCall", "chain-of-thought", "inner-thoughts", "persisted-output", "bash_output", "command_output", "stdout", "stderr",
];
const ATTRS = ["", ' id="1"', ` a="x > y" b='<z>'`, ' args="cat < prod.env"', '\n  id="1"\n  name="x"\n', ' x="a/b/"', " data-x=1", " path=/etc/", " p=a/", " p=/"];
const FENCE_OPEN = [F, "`".repeat(4), "`".repeat(6), "~~~", "~~~~", `${F}ts`, `${F}sh title="a b"`, `> ${F}`, `- ${F}`, `1. ${F}`, `  ${F}`, `    ${F}`, `Run: ${F}sh`, `${F}x${F} inline`, `> > ${F}`, "~~~ info", `* ${F}`];
const FENCE_CLOSE = [F, "`".repeat(4), "~~~", "~~~~", `> ${F}`, `  ${F}`, `- ${F}`, F + " tail"];

/** `weak` are the words before a closer with no opener: they are dropped only when that closer is not in code, so they are checked when the reply has no backtick or ~~~ at all. */
type Gen = { secrets: string[]; weak: string[]; text: string };

function generate(seed: number, opts: { blocks: boolean }): Gen {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const secrets: string[] = [];
  const weak: string[] = [];
  let n = 0;
  const marker = () => {
    let k = n++;
    let s = "zebra";
    do {
      s += String.fromCharCode(97 + (k % 26));
      k = Math.floor(k / 26);
    } while (k);
    return s;
  };
  const secret = () => {
    const m = marker();
    secrets.push(m);
    return m;
  };
  const weakSecret = () => {
    const m = marker();
    weak.push(m);
    return m;
  };
  const sep = () => pick(["\n", "\n\n", " ", "", "\n", "\n"]);
  const esc = (t: string, how: number) =>
    how === 0 ? t : how === 1 ? t.replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;") : t.replace(/</g, "&#60;").replace(/>/g, "&#x3e;").replace(/"/g, "&#34;");
  const fenceLine = () => (r() < 0.5 ? pick(FENCE_OPEN) : pick(FENCE_CLOSE));
  const prose = () => `Plain ${marker().replace("zebra", "word")} prose here.`;

  const body = (name: string, how: number, depth: number, nest = true): string => {
    const parts: string[] = [];
    const count = 1 + Math.floor(r() * 4);
    for (let i = 0; i < count; i++) {
      const k = r();
      if (k < 0.25) parts.push(secret());
      else if (k < 0.4) parts.push(`${secret()}\n${fenceLine()}\n${secret()}`);
      else if (k < 0.5) parts.push(pick(["`", "``", "`" + secret(), secret() + "`", "' ", '"']));
      else if (k < 0.6) parts.push(pick(['"', "'", "`", "\\"]) + esc(`</${name}>`, how) + " " + secret());
      else if (k < 0.7) parts.push(esc(`</${name}>`, how === 0 ? 1 : 0).replace(/^/, pick(["\n", " "])) .replace(/\u0000/g, "") + " ");
      else if (k < 0.8 && depth < 2 && nest) parts.push(`${esc(`<${name}>`, how)}${body(name, how, depth + 1)}${esc(`</${name}>`, how)}`);
      else if (k < 0.9 && depth < 2) {
        const other = pick(NAMES);
        parts.push(`${esc(`<${other}>`, how)}${secret()}${esc(`</${other}>`, how)}`);
      } else parts.push(`${esc(`<${name}/>`, how)} ${secret()}`);
    }
    return parts.join(pick(["", "\n", " "]));
  };
  /** Body text with a plain or escaped closer of this block's own kind removed from the middle ones above: the closer of the block is the last thing. */
  const block = (): { text: string; closed: boolean } => {
    const name = pick(NAMES);
    const how = r() < 0.25 ? (r() < 0.5 ? 1 : 2) : 0;
    const open = esc(`<${name}${pick(ATTRS)}>`, how);
    const closer = esc(pick([`</${name}>`, `</${name.toUpperCase()} >`, `</${name}\n>`]), how);
    const inner = body(name, how, 0);
    return { text: open + inner + closer, closed: true };
  };
  const unclosed = (): string => {
    const name = pick(NAMES);
    const how = r() < 0.2 ? 1 : 0;
    const form = r();
    const head = form < 0.5 ? esc(`<${name}${pick(ATTRS)}>`, how) : form < 0.75 ? esc(`<${name} args="`, how) : esc(`<${name} a=`, how);
    // No nested pair of its own name: a quote left open in the head could swallow its opener and let the pair's closer end the head.
    return head + secret() + sep() + body(name, how, 0, false);
  };

  /** A closer with no opener: whatever came before it was inside a block that was never opened. */
  const leftover = (): string => `${weakSecret()}${sep()}${esc(`</${pick(NAMES)}>`, r() < 0.2 ? 1 : 0)}`;
  /** A block ended early by a closer in its own text: the secret after that closer is outside it, and only the block's real closer, now a leftover, takes it. */
  const early = (): string => {
    const name = pick(NAMES);
    return `<${name}${pick(ATTRS)}>${secret()}</${name}>${sep()}${weakSecret()}</${name}>`;
  };
  const pieces: string[] = [];
  let rest = false;
  const total = 3 + Math.floor(r() * 7);
  for (let i = 0; i < total; i++) {
    const k = r();
    if (rest) {
      // After a tag with no end everything is the block's.
      pieces.push(r() < 0.5 ? secret() : `${fenceLine()}\n${secret()}`);
    } else if (opts.blocks && k < 0.28) pieces.push(block().text);
    else if (opts.blocks && k < 0.36) {
      pieces.push(unclosed());
      rest = true;
    } else if (opts.blocks && k < 0.4) pieces.push(`<!-- ${secret()} -->`);
    else if (opts.blocks && k < 0.46) pieces.push(r() < 0.5 ? leftover() : early());
    else if (k < 0.62) pieces.push(fenceLine());
    else if (k < 0.7) pieces.push(pick(["`", "``", "```", "x`", "`y"]));
    else if (k < 0.78) pieces.push("code line <div>x</div> Array<string> a < b");
    else if (k < 0.84) pieces.push("see <b>this</b>, <br/> then &amp; that");
    else pieces.push(prose());
  }
  return { secrets, weak, text: pieces.map((p, i) => (i ? sep() : "") + p).join("") };
}

/** How many mixes: READ_ALOUD_MIXES overrides the default, for a long run by hand. */
const MIXES = Number(process.env.READ_ALOUD_MIXES) || 3000;

describe("generated replies", () => {
  test("nothing inside a block, or after a tag with no end, is ever in the output", () => {
    const failures: string[] = [];
    let secretsPlaced = 0;
    for (let seed = 1; seed <= MIXES; seed++) {
      const g = generate(seed, { blocks: true });
      secretsPlaced += g.secrets.length + g.weak.length;
      const whole = stripMachineBlocks(g.text);
      const stripped = whole.slice(whole.lastIndexOf(CLOSER_MARK) + 1);
      const spoken = speakableText(g.text);
      const checked = /[`~]/.test(g.text) ? g.secrets : [...g.secrets, ...g.weak];
      const leaked = checked.filter((s) => stripped.includes(s) || spoken.includes(s));
      if (leaked.length && failures.length < 5) failures.push(`seed ${seed}: ${leaked.join(",")}\n${JSON.stringify(g.text)}`);
    }
    if (process.env.READ_ALOUD_MIXES) console.log(`${MIXES} mixes, ${secretsPlaced} markers placed in blocks, ${failures.length} leaks`);
    expect(failures).toEqual([]);
    // The generator really placed markers, and a bare prose word survives the same pipeline.
    expect(secretsPlaced).toBeGreaterThan(MIXES);
    expect(speakableText("A zebraq marker in prose.")).toBe("A zebraq marker in prose.");
  });

  test("prose, ordinary tags and every fence shape come out as they went in when no machine tag is present", () => {
    let changed = 0;
    for (let seed = 1; seed <= MIXES; seed++) {
      const g = generate(seed + 1_000_000, { blocks: false });
      if (stripMachineBlocks(g.text) !== g.text) changed++;
    }
    expect(changed).toBe(0);
  });
});
