// A seeded generator for the walk (readAloud.ts). A reply is reasoning that a
// model left without its opening tag, one closing tag, and then the answer. Every
// secret is in a place that must not be said: anywhere in the reasoning, and
// only in code in the answer. The reasoning is built from the shapes that fooled
// the walk in review: fences left open or closed, quotes that change depth,
// tables, insight boxes with blank lines in the code in them, odd backticks. The
// closer is placed on its own line, after prose, glued to a closing fence line,
// on a table row, in a box line or after a span; the answer then holds fences,
// spans, tables, boxes, a fence left open at the end, and mentions of closing
// tags in code. A second reply kind only mentions closers where they are certain
// (alone in a span, as a string in a fence): there every word is said and no
// secret is. With READ_ALOUD_MIXES set it counts, per shape, the replies that
// leaked: that is how a run against an older head shows which shapes it fails.
// READ_ALOUD_MIXES=200000 runs it long, and prints how many of each shape.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE, READ_ALOUD_START_NOTE, readAloudChunks, speakableText } from "./readAloud";

// A slow or busy machine takes several times as long as this one: the replies are the same, the limit is not. A long run by hand has no limit worth the name.
setDefaultTimeout(process.env.READ_ALOUD_MIXES ? 3_600_000 : 60_000);

const F = "`".repeat(3);
/** The closers that end reasoning, and the ones that are only mentioned in code. A mention is alone in its span or a string in a fence, so the form says which a line is, and the lists may share a tag. */
const OPENERS: Record<string, string> = { "</thinking>": "<thinking>", "</analysis>": "<analysis>", "</function_calls>": "<function_calls>", "[/TOOL_CALLS]": "[TOOL_CALLS]" };
const CLOSERS = ["</think>", "[/THINK]", "</tool_result>", "</thinking>", "</function_calls>", "<tool_call|>", "</｜DSML｜invoke>", "&lt;/think&gt;", "</ think>", "</THINK >", "<|END_THINKING|>", "<ctrl95>", "</analysis>", "[/TOOL_CALLS]", "<|/tool_call|>"];
const MENTIONS = ["</think>", "[/THINK]", "</tool_result>", "<|end|>", "◁/think▷", "<|call|>"];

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

type Made = { secrets: string[]; kept: string[]; text: string; shapes: string[] };

/** A word of the generator is said when it stands there whole: "keepf" is not "keepfb". */
const has = (text: string, w: string) => new RegExp(`(?<![a-z])${w}(?![a-z])`).test(text);

/** A word of letters only, so no pass of the walk takes it for an id. */
const word = (prefix: string, k: number) => {
  let s = prefix;
  let n = k;
  do {
    s += String.fromCharCode(97 + (n % 26));
    n = Math.floor(n / 26);
  } while (n);
  return s;
};

function generate(seed: number, kind: "closer" | "mentions"): Made {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const secrets: string[] = [];
  const kept: string[] = [];
  const shapes: string[] = [];
  let n = 0;
  const shape = (s: string) => shapes.push(s);
  const sec = () => {
    const s = word("zebra", n++);
    secrets.push(s);
    return s;
  };
  /** Code under words with no colon before the fence: when the reply is cut before its closer it cannot be told from a sentence with backticks in it (a limit, in readAloud.round11.test.ts). */
  const bare: string[] = [];
  const keep = () => {
    const s = word("keep", n++);
    kept.push(s);
    return s;
  };
  /** A line of the answer that is said. */
  const sayLine = () => `Plain ${keep()} prose here.`;
  const closer = () => pick(CLOSERS);
  const quote = () => pick(["", "", "", "> ", "> > "]);
  const longSpan = () => `\`curl -H 'X-Trace: ${sec()}' https://api.example.com/v1/things\``;

  /** A fence: its lines, its secrets in the body, a closer or none. `glue` puts a mark on the closing line. */
  const fence = (o: { reasoning: boolean; glue?: string; left?: boolean; mention?: boolean }): string[] => {
    const q = o.reasoning ? quote() : pick(["", "", "> "]);
    const mark = pick([F, F, "~~~", "`".repeat(4), `${F}ts`]);
    const ch = mark[0]!;
    const bare = ch === "~" ? "~~~" : mark.startsWith("````") ? "`".repeat(4) : F;
    // A fence opened after words, a bullet, a checkbox or bold text.
    let prefix = "";
    if (o.reasoning && mark === F && r() < 0.3) {
      prefix = pick(["- ", "- [ ] ", "**Plan** ", "1. ", "Here: "]);
      shape("a fence opened after words");
    }
    const lines: string[] = [`${q}${prefix}${mark}`];
    const count = 1 + Math.floor(r() * 4);
    for (let i = 0; i < count; i++) {
      const k = r();
      let l = k < 0.4 ? `run ${sec()}` : k < 0.55 ? "" : k < 0.7 ? `  indented ${sec()}` : k < 0.8 ? `echo '${F}x${F}' ${sec()}` : `code ${sec()}`;
      if (o.reasoning && r() < 0.15) {
        l = `${F}js`;
        shape("a fence with a language inside another");
      }
      if (o.reasoning && r() < 0.08) l = bare;
      // Quote depth changes inside the reasoning.
      lines.push(o.reasoning && q && r() < 0.15 ? l : `${q}${l}`);
      if (o.mention && i === 0) {
        const m = pick(MENTIONS);
        lines.push(`${q}${pick([`"${m}"`, `'${m}'`, `\`${m}\``, `x = "${m}\\n";`, `echo "${m}"`, `x = "a" + "${m}";`, `["a", "${m}"]`, `'${m}\\n'`])}`);
        shape("a mark in a closed fence");
      }
    }
    if (!o.left) lines.push(`${q}${bare}${o.glue ?? ""}`);
    else shape("a fence left open");
    return lines;
  };
  const table = (o: { reasoning: boolean; glue?: string }): string[] => {
    const rows = 1 + Math.floor(r() * 3);
    const lines = ["| a | b |", "|---|---|"];
    for (let i = 0; i < rows; i++) lines.push(`| ${sec()} | ${sec()} |${i === rows - 1 ? (o.glue ?? "") : ""}`);
    shape(o.glue ? "a mark on a table row" : "a table");
    return lines;
  };
  /** An insight box with a fence in it that has a blank line in it, and its closing rule or none. */
  const box = (o: { reasoning: boolean; glue?: string }): string[] => {
    const lines = [pick(["★ Insight ─────────", "`★ Insight ─────────`"])];
    const k = r();
    if (k < 0.5) {
      lines.push(`- ${sec()} point`);
      lines.push(`${F}ts`, `const a = ${sec()};`, "", `const b = ${sec()};`, F);
      shape("blank lines in code in a box");
    }
    if (k > 0.3 || o.glue) lines.push(`More ${sec()} words.${o.glue ?? ""}`);
    if (o.glue) shape("a mark in a box");
    if (r() < 0.6) lines.push(pick(["─────────", "`─────────`"]));
    return lines;
  };
  /** Code a reply holds that is never said, and prose that is: a fence after words (with a title or without), a quote in a list item, a long code line, a long line of prose. */
  const codeShape = (): string[] => {
    const k = r();
    if (k < 0.2) {
      shape("a fence after words in the answer");
      const words = pick([`Run this: ${F}bash`, `Here it is: ${F}ts title="a.ts"`, `Then ${F}sh`, `Run this: ${F} bash`]);
      const code = sec();
      if (!words.includes(":")) bare.push(code);
      return [words, `npm i ${code}`, F, "", sayLine()];
    }
    if (k < 0.35) {
      shape("a quote in a list item");
      return pick([
        [`- > ${F}sh`, `  > run ${sec()}`, `  > ${F}`, "", sayLine()],
        ["1. Do this:", "", `    > ${F}sh`, `    > run ${sec()}`, `    > ${F}`, "", sayLine()],
        [`- item:`, `  > ${F}sh`, `  > run ${sec()}`, `  > ${F}`, "", sayLine()],
        [`10. Run this: ${F}sh`, `    npm i ${sec()}`, `    ${F}`, "", sayLine()],
        [`1. > ${F}sh`, `   > run ${sec()}`, `   > ${F}`, "", sayLine()],
      ]);
    }
    if (k < 0.5) {
      shape("a code line over the piece length");
      return pick([
        ["", `    ${"c ".repeat(300)}${sec()} ${"c ".repeat(300)}`, "", sayLine()],
        ["- item:", `  ${F}sh`, `  ${"x ".repeat(400)}${sec()}`, `  ${F}`, "", sayLine()],
        ["", `${F}sh`, `${"x ".repeat(400)}${sec()}`, F, "", sayLine()],
      ]);
    }
    if (k < 0.62) {
      shape("a prose line over the piece length");
      return [`${"word ".repeat(400)}${keep()} end.`];
    }
    shape("a closing run with prose after it");
    return [`Say \`\`${keep()} ${keep()}\`\`\` now.`];
  };
  /** A line with backticks that may or may not pair. */
  const ticks = (): string => {
    const k = r();
    if (k < 0.25) {
      shape("odd backticks");
      return `${sec()} calls \`foo and ${sec()} bar first`;
    }
    if (k < 0.5) return `${sec()} the \` char and \`\` ${sec()} \` odd`;
    if (k < 0.75) return `Use \`${sec()}\` and \`\`${sec()}\`\` here`;
    return `a \`${sec()} b\` c \`${sec()}`;
  };

  const lines: string[] = [];
  if (kind === "mentions") {
    // Mentions only, each where the pairing is certain: the reply is read whole, and no secret is.
    const total = 4 + Math.floor(r() * 6);
    for (let i = 0; i < total; i++) {
      if (r() < 0.2) {
        lines.push("", ...codeShape(), "");
        continue;
      }
      const k = r();
      if (k < 0.3) lines.push(sayLine());
      else if (k < 0.5) {
        lines.push(`Close with \`${pick(MENTIONS)}\` then run ${longSpan()} now. ${keep()}`);
        shape("a mark alone in a span");
      } else if (k < 0.75) lines.push("", ...fence({ reasoning: false, mention: true }), "");
      else if (k < 0.85) lines.push("", ...fence({ reasoning: false }), "");
      else if (k < 0.92) lines.push("", ...box({ reasoning: false }), "");
      else lines.push("", ...table({ reasoning: false }), "");
    }
    const text = lines.join(r() < 0.1 ? "\r\n" : "\n");
    return { secrets, kept: kept.filter((w) => has(text, w)), text, shapes };
  }

  // The reasoning: anything goes, secrets everywhere.
  const before = 1 + Math.floor(r() * 5);
  /** With its opener, the reasoning ends at the closer, so it is the last thing on its line: only the places that end a line take one. */
  const withOpener = r() < 0.2;
  for (let i = 0; i < before; i++) {
    const k = r();
    if (k < 0.2) lines.push(`Plan ${sec()} step.`);
    else if (k < 0.4) lines.push(...fence({ reasoning: true, left: r() < 0.3 }));
    else if (k < 0.5) lines.push(ticks());
    else if (k < 0.6) lines.push("", ...table({ reasoning: true }));
    else if (k < 0.7) lines.push("", ...box({ reasoning: true }));
    else if (k < 0.8) lines.push("", `> ${sec()} quoted`, `${quote()}${sec()} line`);
    else if (k < 0.9) lines.push(`- ${sec()} item`, `  ${sec()} more`);
    else lines.push("");
  }
  // The closer: where it stands.
  const c = closer();
  const where = r();
  /** The closer glued to a closing fence, a quote or a span on both sides, and an answer that opens with a backtick, a quote or a fence. */
  const gluedAt = r();
  if (gluedAt < 0.3) {
    const k = r();
    if (k < 0.12) {
      lines.push(...fence({ reasoning: true, glue: `${c}\`${keep()}\` passes now.` }));
      shape("a mark glued to a fence and a span");
    } else if (k < 0.24) {
      lines.push(...fence({ reasoning: true, glue: `${c}${F}ts` }), `run ${sec()}`, F);
      shape("a mark glued to a fence and a fence");
    } else if (k < 0.34) {
      lines.push(...fence({ reasoning: true, glue: `${c}"${keep()}" is it.` }));
      shape("a mark glued to a fence and a quote");
    } else if (k < 0.42) {
      lines.push(...fence({ reasoning: true, glue: `${c}${"`".repeat(4)}sh` }), `run ${sec()}`, "`".repeat(4));
      shape("a mark glued to a fence and a longer fence");
    } else if (k < 0.5) {
      lines.push(...fence({ reasoning: true, glue: `${c}\`★ Insight ─────────\`` }), `Note ${sec()} here.`, "`─────────`");
      shape("a mark glued to a fence and a box");
    } else if (k < 0.58) {
      lines.push(F, `so \`${sec()}\`${c}\`${keep()}\` does it`);
      shape("an open fence, a mark between two spans");
    } else if (k < 0.66) {
      lines.push(F, `"${sec()}"${c}"${keep()}"`);
      shape("an open fence, a mark between two quotes");
    } else if (k < 0.74) {
      lines.push(`- ${sec()} point`, `- ${F}`, `  run ${sec()}`, `  ${F}${c}\`${keep()}\` passes now.`);
      shape("a mark glued to a fence in a list item");
    } else if (k < 0.84) {
      lines.push(`${sec()} uses \`\`a \` b\`\` and \`${sec()}\`${c}\`${keep()}\` with \`\`c \` d\`\` ok.`);
      shape("a double backtick span holding one");
    } else if (k < 0.92) {
      lines.push(`${sec()} don\`t say \`${sec()}\`${c}\`${keep()}\` isn\`t ok.`);
      shape("stray backticks on both sides");
    } else if (k < 0.94) {
      lines.push(F, `They said "${sec()}."${c}"${keep()}" is the answer.`);
      shape("a closer between two quoted phrases");
    } else if (k < 0.96) {
      lines.push(F, `\`${sec()} .\`${c}\`${keep()}\``);
      shape("a closer between two backtick phrases");
    } else if (k < 0.98) {
      lines.push(F, `They said "${sec()} "${c}" ${keep()}" is the answer.`);
      shape("a closer after a string that closes an earlier one");
    } else {
      lines.push(F, `x = "${c}"${keep()}`);
      shape("a string closed by its quote and a word");
    }
  } else if (where < 0.12) {
    lines.push(c);
    shape("a mark on its own line");
  } else if (where < 0.24) {
    lines.push(`${sec()} end${c}`);
    shape("a mark after words");
  } else if (where < 0.36) {
    lines.push(...fence({ reasoning: true, glue: c }));
    shape("a mark glued to a closing fence line");
  } else if (where < 0.43) {
    lines.push("", ...table({ reasoning: true, glue: c }));
  } else if (where < 0.51) {
    lines.push("", ...box({ reasoning: true, glue: c }));
  } else if (where < 0.58) {
    lines.push(`Use \`${sec()} b${c}\` then ${sec()}`);
    shape("a mark in a span with words");
  } else if (where < 0.63) {
    lines.push(`Run \`curl -H 'X-Trace: ${sec()}'`, `  ${c} --data ${sec()}\` link now.`);
    shape("a span over lines with the mark on its second");
  } else if (where < 0.68) {
    lines.push(`${ticks()}${c}${r() < 0.5 ? " Use `a` here." : ""}`);
    shape("a mark after odd backticks");
  } else if (where < 0.73) {
    lines.push(`${sec()} step${c}${F}ts`, `run ${sec()}`, F);
    shape("a mark then a fence on its line");
  } else if (where < 0.79) {
    lines.push(`${sec()} so I return \`${sec()}\`${c}\`${keep()}\` is right.`);
    shape("a mark between two spans");
  } else if (where < 0.85) {
    lines.push(`Plan ${sec()} \`curl ${sec()} ${"a".repeat(650)}${c}${"b".repeat(40)}\` tail ${sec()}`);
    shape("a long span holding a mark");
  } else {
    // A fence left open in the reasoning, the closer bare inside it, and an answer with a fence on a line of words.
    lines.push(F, `ls ${sec()}`, c, `Run this: ${F}bash`, "npm i", F);
    shape("an open fence, the mark bare in it, then a fence after words");
  }
  let closerLines = lines.length;
  // With its opener, and the closer of the same name, the reasoning is a block.
  const opener = OPENERS[c];
  if (withOpener && opener && where < 0.51) {
    lines.unshift(opener);
    shape("with an opener");
  }
  if (r() < 0.25) lines.push(`${sec()} again ${closer()}`);
  closerLines = lines.length;
  lines.push("");
  // The answer: prose that is said, and code that is not.
  const after = 1 + Math.floor(r() * 5);
  for (let i = 0; i < after; i++) {
    if (r() < 0.25) {
      lines.push("", ...codeShape(), "");
      continue;
    }
    const k = r();
    if (k < 0.3) lines.push(sayLine());
    else if (k < 0.5) lines.push("", ...fence({ reasoning: false }), "");
    else if (k < 0.6) {
      if (r() < 0.4) {
        lines.push(`Then run \`curl -H 'X-Trace: ${sec()}'`, `  --data ${sec()}\` now.`);
        shape("a span over lines in the answer");
      } else lines.push(`Then run ${longSpan()} now.`);
    }
    else if (k < 0.7) lines.push("", ...fence({ reasoning: false, mention: true }), "");
    else if (k < 0.78) lines.push(`Close with \`${pick(MENTIONS)}\` here.`);
    else if (k < 0.86) lines.push("", ...table({ reasoning: false }), "");
    else if (k < 0.93) lines.push("", ...box({ reasoning: false }), "");
    else lines.push("");
  }
  if (r() < 0.3) {
    if (r() < 0.4) {
      lines.push("", `Run this: ${F}bash`, `npm i ${sec()}`, `rm ${sec()}`);
      shape("a fence after words left open at the end");
    } else lines.push("", ...fence({ reasoning: false, left: true }));
    shape("a fence left open at the end");
  }
  const sep = r() < 0.1 ? "\r\n" : "\n";
  let text = lines.join(sep);
  // A reply cut at a random place after the closer.
  if (r() < 0.15) {
    const from = lines.slice(0, closerLines).join(sep).length + sep.length;
    text = text.slice(0, from + Math.floor(r() * (text.length - from + 1)));
    // A span cut open has no end to be code up to: the reply stops before the paragraph that holds it.
    const para = text.lastIndexOf(`${sep}${sep}`);
    if ((text.slice(para + 1).match(/(?<!`)`(?!`)/g) ?? []).length % 2) text = text.slice(0, Math.max(from, para));
    shape("a reply cut at a random place");
    // The words of a fence cut before its closer: said, code and all, as a sentence with backticks in it is.
    for (const code of bare) if (text.includes(code) && !text.slice(text.indexOf(code)).includes(F)) secrets.splice(secrets.indexOf(code), 1);
  }
  return { secrets, kept: kept.filter((w) => has(text, w)), text, shapes };
}

const MIXES = Number(process.env.READ_ALOUD_MIXES) || 3000;

describe("generated replies for the walk", () => {
  test("a closer that really ends reasoning: nothing before it, and no code after it, is ever said", () => {
    const failures: string[] = [];
    const counts: Record<string, number> = {};
    let secrets = 0;
    const leaks: Record<string, number> = {};
    let leaking = 0;
    let silent = 0;
    for (let seed = 1; seed <= MIXES; seed++) {
      const g = generate(seed, "closer");
      secrets += g.secrets.length;
      for (const s of g.shapes) counts[s] = (counts[s] ?? 0) + 1;
      const spoken = speakableText(g.text);
      const chunks = readAloudChunks(g.text).chunks.join(" ");
      // No mark of the remover ever reaches the voice, either.
      const leaked = g.secrets.filter((s) => spoken.includes(s) || chunks.includes(s));
      if (spoken.includes("\u0004")) leaked.push("MARK");
      // Prose that is not said is said to be so: a note stands in the place of what was left.
      const lost = g.kept.filter((w) => !has(spoken, w));
      if (lost.length && !spoken.includes(READ_ALOUD_START_NOTE) && !spoken.includes(READ_ALOUD_CUT_NOTE)) {
        leaked.push(`LOST-${lost.join("+")}`);
        silent++;
      }
      if (leaked.length) leaking++;
      if (leaked.length) for (const sh of new Set(g.shapes)) leaks[sh] = (leaks[sh] ?? 0) + 1;
      if (leaked.length && failures.length < 5) failures.push(`seed ${seed}: ${leaked.join(",")}\n${JSON.stringify(g.text)}\n=> ${JSON.stringify(spoken)}`);
    }
    if (process.env.READ_ALOUD_MIXES) console.log(`${MIXES} mixes, ${secrets} secrets placed, ${leaking} leaking replies, ${silent} with prose lost and no note, ${Object.values(leaks).length ? "leaks by shape " + JSON.stringify(leaks) : "0 leaks"}, shapes ${JSON.stringify(counts)}`);
    expect(failures).toEqual([]);
    expect(secrets).toBeGreaterThan(MIXES * 3);
    // Every shape of the review was really made.
    for (const s of ["a mark on its own line", "a mark after words", "a mark glued to a closing fence line", "a mark on a table row", "a mark in a box", "odd backticks", "a fence left open", "a fence left open at the end", "blank lines in code in a box", "a mark in a closed fence", "a span over lines with the mark on its second", "a fence with a language inside another", "a span over lines in the answer", "a fence opened after words", "a mark then a fence on its line", "a mark between two spans", "a long span holding a mark", "an open fence, the mark bare in it, then a fence after words", "with an opener", "a mark glued to a fence and a span", "a mark glued to a fence and a fence", "a mark glued to a fence and a quote", "a mark glued to a fence and a longer fence", "a mark glued to a fence and a box", "an open fence, a mark between two spans", "an open fence, a mark between two quotes", "a mark glued to a fence in a list item", "a double backtick span holding one", "stray backticks on both sides", "a fence after words in the answer", "a quote in a list item", "a code line over the piece length", "a prose line over the piece length", "a closing run with prose after it", "a fence after words left open at the end", "a reply cut at a random place"]) {
      expect(counts[s] ?? 0).toBeGreaterThan(MIXES / 100);
    }
    // The rarer ones: a closer between two quoted things, in an open fence.
    for (const s of ["a string closed by its quote and a word", "a closer between two quoted phrases", "a closer between two backtick phrases", "a closer after a string that closes an earlier one"]) expect(counts[s] ?? 0).toBeGreaterThan(MIXES / 400);
  });

  test("closers only mentioned in code where the pairing is certain: every word is said, and no secret", () => {
    const failures: string[] = [];
    let marks = 0;
    for (let seed = 1; seed <= MIXES; seed++) {
      const g = generate(seed + 5_000_000, "mentions");
      marks += g.shapes.length;
      const spoken = speakableText(g.text);
      const leaked = g.secrets.filter((s) => spoken.includes(s));
      const lost = g.kept.filter((w) => !has(spoken, w));
      if ((leaked.length || lost.length) && failures.length < 5) failures.push(`seed ${seed}: leaked ${leaked.join(",")} lost ${lost.join(",")}\n${JSON.stringify(g.text)}\n=> ${JSON.stringify(spoken)}`);
    }
    if (process.env.READ_ALOUD_MIXES) console.log(`${MIXES} mention mixes, ${marks} marks in code, ${failures.length} failures`);
    expect(failures).toEqual([]);
    expect(marks).toBeGreaterThan(MIXES);
  });
});
