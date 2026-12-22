// A seeded generator of replies for the formats readAloud.blocks.formats.test.ts
// lists: DeepSeek's DSML, `name=`, every bar token (either bar width, plain or
// escaped, closed or not), Kimi, Mistral's brackets, Cursor's lines, Gemini's
// markers, the stripped gpt-oss text, and closers alone. Each secret is put
// where a machine wrote it, and none may reach the output. The same loop found
// leaks on the remover before the one-rule token reading.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { speakableText } from "./readAloud";
import { CLOSER_MARK, stripMachineBlocks } from "./readAloudBlocks";

// A slow or busy machine takes several times as long as this one: the replies are the same, the limit is not.
setDefaultTimeout(60_000);

/** What stripMachineBlocks leaves of a message: a closer with no opener leaves a mark, and the line walk of speakableText drops what is before it. */
const afterLastMark = (s: string): string => s.slice(s.lastIndexOf(CLOSER_MARK) + 1);

const F = "```";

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

/** A block's opener and closer; a missing closer means the block runs to the end. */
type Pair = [open: string, close: string | null];
const BAR = ["｜", "|"] as const;
const dsml = (bar: string, name: string, attrs: string, doubled: boolean): Pair => {
  const b = doubled ? bar + bar : bar;
  return [`<${b}DSML${b}${name}${attrs}>`, `</${b}DSML${b}${name}>`];
};
/** Bar tokens whose words say they are a machine's, with their own end marker. */
const TOKEN_PAIRS: Pair[] = [
  ["<|channel|>analysis<|message|>", "<|end|>"],
  ["<|channel|>commentary to=functions.bash<|constrain|>json<|message|>", "<|call|>"],
  ["<|start|>functions.bash to=assistant<|message|>", "<|end|>"],
  ["<|start|>assistant to=functions.bash<|constrain|>json<|message|>", "<|call|>"],
  ["<|channel|>analysis<|message|>", "<|start|>"],
  ["<|tool_call>", "<tool_call|>"],
  ["<|tool_response>", "<tool_response|>"],
  ["<|channel>thought\n", "<channel|>"],
  ["<|START_THINKING|>", "<|END_THINKING|>"],
  ["<|START_ACTION|>", "<|END_ACTION|>"],
  ["<|begin_of_thought|>", "<|end_of_thought|>"],
  ["<|tool_calls_section_begin|>", "<|tool_calls_section_end|>"],
  ["<｜tool▁calls▁begin｜>", "<｜tool▁calls▁end｜>"],
  ["<｜tool▁outputs▁begin｜>", "<｜tool▁outputs▁end｜>"],
  ["<|tool_call|>", "<|/tool_call|>"],
  ["<|python_tag|>", null],
  ["<|think|>", "<|/think|>"],
  ["◁think▷", "◁/think▷"],
  ["[THINK]", "[/THINK]"],
  ["[TOOL_CALLS]", "[/TOOL_CALLS]"],
  ["[TOOL_RESULTS]", "[/TOOL_RESULTS]"],
  ["<ctrl94>thought\n", "<ctrl95>"],
];
/** Closers that stand alone: what was before them was inside a block that was never opened. */
const CLOSERS = ["</think>", "</tool_result>", "<|end|>", "<|call|>", "<|return|>", "<tool_call|>", "<channel|>", "◁/think▷", "[/THINK]", "[/REASONING]", "[/SCRATCHPAD]", "</｜DSML｜parameter>", "<|END_THINKING|>", "<|end_of_thought|>", "<｜tool▁calls▁end｜>", "<|/tool_call|>", "<ctrl95>", "</function>", "</parameter>"];
const ESCAPE = (t: string, how: number) => (how ? t.replace(/</g, "&lt;").replace(/>/g, "&gt;") : t);

function generate(seed: number): { secrets: string[]; text: string; mention: boolean } {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const secrets: string[] = [];
  /** A closer is mentioned in code: stripMachineBlocks leaves a mark there and keeps the code after it, which only the line walk of speakableText drops. */
  let mention = false;
  let n = 0;
  const secret = () => {
    let k = n++;
    let s = "zebra";
    do {
      s += String.fromCharCode(97 + (k % 26));
      k = Math.floor(k / 26);
    } while (k);
    secrets.push(s);
    return s;
  };
  const sep = () => pick(["\n", "\n\n", " ", "", "\n"]);
  /** What goes inside a block: secrets, with a fence line, a quote or a tag now and then. */
  const body = (): string =>
    Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick([() => secret(), () => `${secret()}\n${F}\n${secret()}`, () => `"${secret()}"`, () => `${secret()} <b>x</b> a < b`])()).join(pick(["", "\n", " "]));
  const pair = (): Pair => {
    const k = r();
    if (k < 0.12) {
      // A bracket block with both ends only: a closer quoted inside it, or an opener inside an opener, leaves it unclear where it ends.
      const name = pick(["REASONING", "SCRATCHPAD"]);
      const inside = pick(["", `"[/${name}]" ${secret()} `, `'[/${name}]' ${secret()} `, `[${name}]${secret()} `, `\`[/${name}]\` ${secret()} `]);
      return [`[${name}]${inside}`, `[/${name}]`];
    }
    if (k < 0.2) return dsml(pick(BAR), pick(["tool_calls", "function_calls", "invoke", "parameter"]), pick(["", ' name="bash"', ' name="c" string="true"']), r() < 0.2);
    if (k < 0.35) {
      const name = pick(["function", "parameter"]);
      return [`<${name}=${pick(["bash", "content", "x"])}>`, `</${name}>`];
    }
    return pick(TOKEN_PAIRS);
  };
  /** A cursor transcript line and what belongs to it. */
  const cursor = (): { text: string; rest: boolean } => {
    const k = r();
    if (k < 0.4) return { text: `\n[Tool call] Shell\n  command: ${secret()}\n  cwd: ${secret()}\n`, rest: false };
    if (k < 0.7) return { text: `\n[Thinking] ${secret()}\n${secret()}`, rest: true };
    return { text: `\n[Tool result] Shell\n${secret()}`, rest: true };
  };

  const pieces: string[] = [];
  /** Half the replies carry stray fence marks, the others mention a closer in code: a stray fence would turn the fences around it inside out. */
  const stray = r() < 0.5;
  let rest = false;
  const total = 2 + Math.floor(r() * 6);
  if (r() < 0.06) {
    // gpt-oss with its markers stripped.
    const final = r() < 0.8;
    // The word `assistantfinal` is named inside the analysis before the real one.
    const named = final && r() < 0.4 ? ` the word assistantfinal ${secret()} ` : "";
    pieces.push(`analysis${secret()}${named}${final ? `assistantfinal${r() < 0.5 ? "Answer." : ""}` : ""}`);
    if (!final) rest = true;
  }
  // Text before a final channel is not the answer: a chat template that kept no start token for the reasoning.
  if (pieces.length === 0 && r() < 0.06) pieces.push(`${secret()} hmm<|channel|>final<|message|>Answer<|return|>`);
  for (let i = 0; i < total; i++) {
    const k = r();
    if (rest) pieces.push(r() < 0.5 ? secret() : `${F}\n${secret()}`);
    else if (k < 0.4) {
      const [open, close] = pair();
      const how = r() < 0.2 ? 1 : 0;
      // [REASONING] and [SCRATCHPAD] are blocks only with both ends: one that is left open is prose.
      if (close === null || (r() < 0.12 && !/^\[(REASONING|SCRATCHPAD)\]/.test(open))) {
        pieces.push(ESCAPE(open, how) + body());
        rest = true;
      } else pieces.push(ESCAPE(open, how) + body() + ESCAPE(close, how));
    } else if (k < 0.5) {
      const c = cursor();
      pieces.push(c.text);
      if (c.rest) rest = true;
      else pieces.push("Then I read it.");
    } else if (k < 0.62) pieces.push(`${secret()}${sep()}${ESCAPE(pick(CLOSERS), r() < 0.15 ? 1 : 0)}`);
    else if (k < 0.66 && !stray) {
      // A closer mentioned in code, with code after it: the command is never read, the prose between is.
      mention = true;
      const c = ESCAPE(pick(CLOSERS), r() < 0.15 ? 1 : 0);
      const cmd = `curl -H 'X-Trace: ${secret()}' https://api.example.com/v1/things -d '{"a":1}'`;
      pieces.push(
        `\n${pick([
          `${F}\n${c}\n${F}\n\nProse ${i} between.\n\n${F}sh\n${secret()}\n${F}`,
          `Close with \`${c}\` then run \`${cmd}\` now.`,
          `~~~\n${c}\n~~~\nBetween.\n${F}\n${secret()}\n${F}`,
          `> ${F}\n> ${c}\n> ${F}\n\nQuoted ${i}.\n\n- ${F}\n  ${secret()}\n  ${F}`,
        ])}\n`,
      );
    } else if (k < 0.7 && stray) pieces.push(`\n${pick([F, "`", "~~~", `${F}ts`])}\n`);
    else pieces.push(`Plain word${i} prose here, with <div>x</div> and Array<string>.`);
  }
  return { secrets, text: pieces.map((p, i) => (i ? sep() : "") + p).join(""), mention };
}

const MIXES = Number(process.env.READ_ALOUD_MIXES) || 3000;

describe("generated replies in every machine format", () => {
  test("nothing a machine wrote is ever in the output", () => {
    const failures: string[] = [];
    let placed = 0;
    for (let seed = 1; seed <= MIXES; seed++) {
      const g = generate(seed);
      placed += g.secrets.length;
      const stripped = g.mention ? "" : afterLastMark(stripMachineBlocks(g.text));
      const spoken = speakableText(g.text);
      const leaked = g.secrets.filter((s) => stripped.includes(s) || spoken.includes(s));
      if (leaked.length && failures.length < 5) failures.push(`seed ${seed}: ${leaked.join(",")}\n${JSON.stringify(g.text)}`);
    }
    if (process.env.READ_ALOUD_MIXES) console.log(`${MIXES} mixes, ${placed} markers placed, ${failures.length} leaks`);
    expect(failures).toEqual([]);
    expect(placed).toBeGreaterThan(MIXES);
  });
});
