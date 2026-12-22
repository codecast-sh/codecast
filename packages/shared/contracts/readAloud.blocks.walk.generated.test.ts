// A seeded generator for the walk (readAloud.ts). A reply is reasoning that a
// model left without its opening tag, one closing tag, and then the answer. Every
// secret is in a place that must not be said: anywhere in the reasoning, and
// only in code in the answer. The reasoning is built from the shapes that fooled
// the walk in review: fences left open or closed, quotes that change depth,
// tables, insight boxes with blank lines in the code in them, odd backticks. The
// closer is placed on its own line, after prose, glued to a closing fence line,
// on a table row, in a box line or after a span; the answer then holds fences,
// spans, tables, boxes, a fence left open at the end, and mentions of closing
// tags in code. A second reply kind only mentions closers, in places where the
// pairing is certain: there every word is said and no secret is.
// READ_ALOUD_MIXES=200000 runs it long, and prints how many of each shape.
import { describe, expect, test } from "bun:test";
import { readAloudChunks, speakableText } from "./readAloud";

const F = "`".repeat(3);
/** The closers that end reasoning, and the ones that are only mentioned in code: the two lists share none, so a line says which it is. */
const CLOSERS = ["</thinking>", "</function_calls>", "<tool_call|>", "</｜DSML｜invoke>", "&lt;/think&gt;", "</ think>", "</THINK >", "<|END_THINKING|>", "<ctrl95>", "</analysis>", "[/TOOL_CALLS]", "<|/tool_call|>"];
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

/**
 * Whether a reply is one no rule can read right: a closer that ends reasoning
 * sits in a fence that pairs up as closed with no fence run between the fence's
 * opener and its end, and no fence is left open anywhere. That text is the same
 * as a reply that mentions the closer in code, which must be read, so the
 * generator does not count it. Fences are paired the way a reader pairs them.
 */
function ambiguous(text: string): boolean {
  const lines = text.split(/\r?\n/);
  const runs: Array<{ at: number; ch: string; len: number; bare: boolean; depth: number }> = [];
  lines.forEach((raw, at) => {
    const m = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?((?:>\s*)*)(`{3,}|~{3,})(.*)$/.exec(raw);
    if (m) runs.push({ at, ch: m[2]![0]!, len: m[2]!.length, bare: !m[3]!.replace(/\u0004/g, "").trim(), depth: (m[1]!.match(/>/g) ?? []).length });
  });
  const closed: Array<[number, number]> = [];
  let open: (typeof runs)[number] | null = null;
  for (const run of runs) {
    if (open && run.ch === open.ch && run.len >= open.len && run.bare && run.depth === open.depth) {
      closed.push([open.at, run.at]);
      open = null;
    } else if (!open) open = run;
  }
  if (open) return false;
  const real = lines.flatMap((l, at) => (CLOSERS.some((c) => l.includes(c)) ? [at] : []));
  return real.some((at) => closed.some(([from, to]) => at > from && at < to && !runs.some((r) => r.at > from && r.at < to)));
}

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
    const lines: string[] = [`${q}${mark}`];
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
        lines.push(`${q}${pick(MENTIONS)}`);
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
    return { secrets, kept, text: lines.join(r() < 0.1 ? "\r\n" : "\n"), shapes };
  }

  // The reasoning: anything goes, secrets everywhere.
  const before = 1 + Math.floor(r() * 5);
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
  if (where < 0.2) {
    lines.push(c);
    shape("a mark on its own line");
  } else if (where < 0.4) {
    lines.push(`${sec()} end${c}`);
    shape("a mark after words");
  } else if (where < 0.55) {
    lines.push(...fence({ reasoning: true, glue: c }));
    shape("a mark glued to a closing fence line");
  } else if (where < 0.65) {
    lines.push("", ...table({ reasoning: true, glue: c }));
  } else if (where < 0.78) {
    lines.push("", ...box({ reasoning: true, glue: c }));
  } else if (where < 0.87) {
    lines.push(`Use \`${sec()} b${c}\` then ${sec()}`);
    shape("a mark in a span with words");
  } else if (where < 0.94) {
    lines.push(`Run \`curl -H 'X-Trace: ${sec()}'`, `  ${c} --data ${sec()}\` link now.`);
    shape("a span over lines with the mark on its second");
  } else {
    lines.push(`${ticks()}${c}${r() < 0.5 ? " Use `a` here." : ""}`);
    shape("a mark after odd backticks");
  }
  if (r() < 0.25) lines.push(`${sec()} again ${closer()}`);
  lines.push("");
  // The answer: prose that is said, and code that is not.
  const after = 1 + Math.floor(r() * 5);
  for (let i = 0; i < after; i++) {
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
    lines.push("", ...fence({ reasoning: false, left: true }));
    shape("a fence left open at the end");
  }
  return { secrets, kept, text: lines.join(r() < 0.1 ? "\r\n" : "\n"), shapes };
}

const MIXES = Number(process.env.READ_ALOUD_MIXES) || 3000;

describe("generated replies for the walk", () => {
  test("a closer that really ends reasoning: nothing before it, and no code after it, is ever said", () => {
    const failures: string[] = [];
    const counts: Record<string, number> = {};
    let secrets = 0;
    let skipped = 0;
    for (let seed = 1; seed <= MIXES; seed++) {
      const g = generate(seed, "closer");
      if (ambiguous(g.text)) {
        skipped++;
        continue;
      }
      secrets += g.secrets.length;
      for (const s of g.shapes) counts[s] = (counts[s] ?? 0) + 1;
      const spoken = speakableText(g.text);
      const chunks = readAloudChunks(g.text).chunks.join(" ");
      const leaked = g.secrets.filter((s) => spoken.includes(s) || chunks.includes(s));
      if (leaked.length && failures.length < 5) failures.push(`seed ${seed}: ${leaked.join(",")}\n${JSON.stringify(g.text)}\n=> ${JSON.stringify(spoken)}`);
    }
    if (process.env.READ_ALOUD_MIXES) console.log(`${MIXES} mixes (${skipped} skipped as ambiguous), ${secrets} secrets placed, ${failures.length} leaks, shapes ${JSON.stringify(counts)}`);
    expect(failures).toEqual([]);
    expect(secrets).toBeGreaterThan(MIXES * 3);
    // Every shape of the review was really made.
    for (const s of ["a mark on its own line", "a mark after words", "a mark glued to a closing fence line", "a mark on a table row", "a mark in a box", "odd backticks", "a fence left open", "a fence left open at the end", "blank lines in code in a box", "a mark in a closed fence", "a span over lines with the mark on its second", "a fence with a language inside another", "a span over lines in the answer"]) {
      expect(counts[s] ?? 0).toBeGreaterThan(MIXES / 100);
    }
  });

  test("closers only mentioned in code where the pairing is certain: every word is said, and no secret", () => {
    const failures: string[] = [];
    let marks = 0;
    for (let seed = 1; seed <= MIXES; seed++) {
      const g = generate(seed + 5_000_000, "mentions");
      marks += g.shapes.length;
      const spoken = speakableText(g.text);
      const leaked = g.secrets.filter((s) => spoken.includes(s));
      const lost = g.kept.filter((w) => !spoken.includes(w));
      if ((leaked.length || lost.length) && failures.length < 5) failures.push(`seed ${seed}: leaked ${leaked.join(",")} lost ${lost.join(",")}\n${JSON.stringify(g.text)}\n=> ${JSON.stringify(spoken)}`);
    }
    if (process.env.READ_ALOUD_MIXES) console.log(`${MIXES} mention mixes, ${marks} marks in code, ${failures.length} failures`);
    expect(failures).toEqual([]);
    expect(marks).toBeGreaterThan(MIXES);
  });
});
