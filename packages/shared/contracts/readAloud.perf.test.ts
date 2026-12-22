// Reading aloud runs inside a server mutation on every chunk, and on every
// device that reads a reply: its time must grow with the message, not with its
// square. Each shape is the worst case of one kind of pattern (an opener that
// never closes, a run that backs up at every step), made in two sizes. Every
// budget is on growth, never on a wall-clock number that a busy machine breaks:
// four times the text must not take ten times as long (linear takes four, a
// square sixteen). Time is the processor time of the run, and each size is the
// best of several runs, so other work on the machine does not move it.
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE, readAloudChunks, speakChunks, speakableText } from "./readAloud";

/**
 * READ_ALOUD_PERF=full runs every shape at 200 KB and every scanner shape at
 * 5 MB. The default is every shape at 100 KB, and a few shapes of the scanner at
 * 4 MB: a ratio still tells a square from a line there, and a
 * small machine finishes it. (A size under 650 KB is cheaper per byte than one
 * over it, so the large size is not set where the quarter of it falls under.)
 */
const FULL = process.env.READ_ALOUD_PERF === "full";
const SMALL = FULL ? 200_000 : 100_000;
const BIG = FULL ? 5_000_000 : 4_000_000;
/** The shapes of the large sizes: all of them with the full run, else one of each family. */
const some = (all: string[], few: string[]): string[] => (FULL ? all : few);
const F3 = "`".repeat(3);

const SHAPES: Record<string, (n: number) => string> = {
  openThinking: (n) => "<thinking> ".repeat(n / 11),
  openComments: (n) => "<!-- a ".repeat(n / 7),
  openPre: (n) => "<pre ".repeat(n / 5),
  openReminder: (n) => "<system-reminder>x".repeat(n / 18),
  openInsight: (n) => "★ Insight x\n".repeat(n / 12),
  // A header with no line end ahead, so no header is complete: each one used to look to the end of the text.
  insightNoNewline: (n) => "★ Insight ".repeat(n / 10),
  insightTickedNoNewline: (n) => "`⭐ Insight ".repeat(n / 12),
  insightFarNewline: (n) => "★ Insight ".repeat(n / 10) + "\n",
  insightNoRule: (n) => "★ Insight\nbody\n".repeat(n / 16),
  insightRuleLast: (n) => "★ Insight\nbody\n".repeat(n / 16) + "\n─────",
  // A long line with code spans, cut into pieces that must not split one.
  spansInLongLine: (n) => ("word ".repeat(40) + "`" + "c".repeat(60) + "` ").repeat(n / 270),
  openSpansInLongLine: (n) => "`a ".repeat(n / 3),
  // Closing machine tags with nothing open, closers of every kind, special tokens.
  leftoverClosers: (n) => "a </think> b ".repeat(n / 13),
  manyLeftovers: (n) => "</think>".repeat(n / 8),
  bracketMarkers: (n) => "[THINK]a".repeat(n / 8),
  bracketCloseOnly: (n) => "[/THINK]".repeat(n / 8),
  // An opener that is a block only with its closer, and never gets one: each used to look to the end of the text.
  pairedOpens: (n) => "[REASONING]\n[SCRATCHPAD] ".repeat(n / 25),
  harmonyOpens: (n) => "<|channel|>analysis".repeat(n / 19),
  deepseekOpens: (n) => "<｜tool▁calls▁begin｜>".repeat(n / 21),
  specialTokens: (n) => "<|a|>".repeat(n / 5),
  specialNoEnd: (n) => "<|aaaa".repeat(n / 6),
  brackets: (n) => "[".repeat(n),
  bracketLines: (n) => "[\n".repeat(n / 2),
  linkOpens: (n) => "[a](".repeat(n / 4),
  footnotes: (n) => "[^a".repeat(n / 3),
  stars: (n) => "**a ".repeat(n / 4),
  starLines: (n) => "**a\n".repeat(n / 4),
  underscores: (n) => " _a".repeat(n / 3),
  tickRuns: (n) => "`a``".repeat(n / 4),
  // Runs of different lengths that never pair, and a fence that opens after words with spaces in front of its run.
  tickRunsMixed: (n) => "``a` ".repeat(n / 6),
  tickRunsDescending: (n) => Array.from({ length: n / 12 }, (_, i) => "`".repeat(1 + (i % 9)) + "a ").join(""),
  fenceAfterWordsSpaces: (n) => ("x" + "`".repeat(200) + " ".repeat(390) + "!\n").repeat(n / 593),
  // The info string of a fence after words, a quote that stays in a list item, marks between spans of two runs, and code lines past the piece length.
  markStrings: (n) => "```\n" + ' "</think>"'.repeat(n / 12) + "\n```\n",
  fenceInfoAttrs: (n) => ("x ```ts" + ' a="b"'.repeat(200) + " !\n").repeat(n / 1210),
  quotedListLong: (n) => "1. a\n\n    > ```sh\n    > x\n".repeat(n / 30),
  markDoubleSpans: (n) => "``a ` b`` `</think>` ".repeat(n / 22),
  longIndentedCode: (n) => ("\n    " + "c ".repeat(600)).repeat(n / 1206),
  quotes: (n) => "> ".repeat(n / 2) + "x",
  quotedFences: (n) => "> ```\n".repeat(n / 6),
  headingSpaces: (n) => "# a" + " ".repeat(n) + "x",
  headingHashes: (n) => "# a" + " #".repeat(n / 2) + "x",
  spaces: (n) => "a" + " ".repeat(n) + "b",
  dots: (n) => "a.".repeat(n / 2),
  dotRun: (n) => ".".repeat(n) + "x",
  punctuation: (n) => "(((".repeat(n / 3) + "x" + ")!".repeat(n / 2) + "z",
  quotesEnd: (n) => '"'.repeat(n) + "x",
  listFences: (n) => "- ```\nx\n".repeat(n / 8),
  textFences: (n) => "a: ```\n".repeat(n / 7),
  mixedFences: (n) => Array.from({ length: n / 12 }, (_, i) => (i % 2 ? "> " : "") + F3 + "`".repeat(i % 7) + "\nx").join("\n"),
  indentedFences: (n) => Array.from({ length: n / 12 }, (_, i) => " ".repeat(i % 40) + F3 + "\nx").join("\n"),
  dashes: (n) => "a|b\n" + "-- ".repeat(n / 3) + "x",
  entities: (n) => "&amp;".repeat(n / 5),
  commas: (n) => "a ,".repeat(n / 3),
  longWord: (n) => "abcdefghijklmnopqrstuv".repeat(n / 22),
  jsonOpens: (n) => '{"a":'.repeat(n / 5),
  slashes: (n) => "aB1/".repeat(n / 4),
  hyphens: (n) => "aB1-".repeat(n / 4),
  // The blocks a machine writes: many closed ones, openers that pile up inside one, quoted closers, fences around tags.
  closedBlocks: (n) => "a <tool_call>{}</tool_call> ".repeat(n / 27),
  nestedOpens: (n) => "<thinking>".repeat(n / 10) + "</thinking>",
  quotedClosers: (n) => "<tool_call>" + '"</tool_call>'.repeat(n / 13),
  openersWithSpaces: (n) => "<thinking " + " ".repeat(n),
  openersWithAttrs: (n) => "<tool_call a=1 ".repeat(n / 15),
  tagsInSpans: (n) => "`<thinking>` ".repeat(n / 13),
  tagsInBigSpan: (n) => "`" + "<thinking>".repeat(n / 10) + "`",
  tickRunsAndTags: (n) => "``a`<thinking>".repeat(n / 14),
  fencedTags: (n) => (F3 + "\n<thinking>\n" + F3 + "\n").repeat(n / 20),
  unclosedFencesAndTags: (n) => (F3 + "\n<tool_use>\n").repeat(n / 15),
  tildeFencesAndTags: (n) => "~~~\n<invoke>\n".repeat(n / 14),
  quotedFencesAndTags: (n) => "> ".repeat(n / 20) + "```\n<thinking>\n",
  selfClosing: (n) => '<invoke name="x"/>'.repeat(n / 18),
  commentOpens: (n) => "<!-- ".repeat(n / 5) + "<thinking>",
  // Block removal knows nothing of fences, and must stay linear on what a scanner can be fed.
  bareOpeners: (n) => "<think".repeat(n / 6),
  openQuotes: (n) => '<think a="'.repeat(n / 10),
  singleQuotes: (n) => "<tool_call a='x ".repeat(n / 16),
  nestedOpeners: (n) => "<think>".repeat(n / 7),
  nestedWithCloser: (n) => "<think>".repeat(n / 14) + "</think>".repeat(n / 16),
  quotedClosers: (n) => "<think>" + '"</think>'.repeat(n / 9),
  escapedOpeners: (n) => "&lt;think&gt;".repeat(n / 13),
  escapedBare: (n) => "&lt;think&gt".repeat(n / 11),
  distinctNames: (n) => Array.from({ length: n / 12 }, (_, i) => `<tool-${i}>`).join(" "),
  longName: (n) => `<tool_${"a".repeat(n)}>`,
  longTag: (n) => `<tool_call ${"x ".repeat(n / 2)}`,
  insideTagLt: (n) => "<tool_call a=b ".repeat(n / 15),
  backtickTags: (n) => "`<think>` ".repeat(n / 10),
  fencesAndTags: (n) => "```\n<tool_result>\nx\n```\n".repeat(n / 26),
  // A name of many words (it was quadratic: every position was tried as the start of a machine name).
  longNameUnderscores: (n) => `<${"a_".repeat(n / 2)}>`,
  longNameColons: (n) => `<${"a:".repeat(n / 2)}>`,
  longNameHyphens: (n) => `<${"a-".repeat(n / 2)}>`,
  longFamilyName: (n) => `<tool_${"a_".repeat(n / 2)}>`,
  manyLongNames: (n) => `<${"a_".repeat(30)}x> `.repeat(n / 64),
  // The formats of the one bar rule, Cursor's lines, DSML, `name=`, Kimi, escapes and invisible characters.
  barNames: (n) => "<|a_tool|>".repeat(n / 10),
  barLeftovers: (n) => "<|end|>".repeat(n / 7),
  barTrailing: (n) => "<tool_call|>".repeat(n / 12),
  barOpenThenMany: (n) => "<|tool_call>" + "<|x|>".repeat(n / 5),
  harmonyNoEnd: (n) => "<|channel|>analysis<|message|>x".repeat(n / 31),
  harmonyFunctionHeaders: (n) => "<|start|>functions.bash to=assistant<|message|>x".repeat(n / 47),
  dsmlOpens: (n) => "<｜DSML｜invoke ".repeat(n / 16),
  dsmlClosed: (n) => "<｜DSML｜invoke>x</｜DSML｜invoke>".repeat(n / 31),
  dsmlBars: (n) => "<" + "｜".repeat(n) + "invoke>",
  equalsNames: (n) => "<function=a>".repeat(n / 12),
  kimiOpens: (n) => "◁think▷".repeat(n / 7),
  kimiClosers: (n) => "◁/think▷".repeat(n / 8),
  cursorLines: (n) => "[Tool call] a\n  b\n".repeat(n / 19),
  cursorIndentRun: (n) => "[Tool call] a\n" + "  b\n".repeat(n / 5),
  cursorBlankRun: (n) => "[Tool call] a\n" + "\n".repeat(n),
  cursorThinking: (n) => "[Thinking] a\n".repeat(n / 13),
  zeroWidth: (n) => "<\u200Bthink>".repeat(n / 8),
  jsonEscapes: (n) => "\\u003cthink\\u003e".repeat(n / 18),
  doubleEscapes: (n) => "&amp;amp;amp;".repeat(n / 13),
  ampRuns: (n) => "&" + "amp;".repeat(n / 4),
  strippedHarmony: (n) => "analysisx" + "assistantfina ".repeat(n / 14),
  ctrlMarkers: (n) => "<ctrl94>".repeat(n / 8),
  // Closing tags the walk judges, on one line and on many: in a span of their own, real, in a table, a box, a fence, an open fence, a quote.
  markSpansTight: (n) => "`</think>`".repeat(n / 10),
  markSpansWords: (n) => "x `</think>`".repeat(n / 12),
  markSpans: (n) => "`</think>` ".repeat(n / 11),
  markBrackets: (n) => "`[/THINK]`,".repeat(n / 10),
  markPrompt: (n) => "Use `</tool_result>` and `</think>` in the prompt. ".repeat(n / 50),
  markReal: (n) => "x</think> ".repeat(n / 10),
  markRealLines: (n) => "x</think>\n".repeat(n / 10),
  markOddRuns: (n) => "a `b</think>\n".repeat(n / 13),
  markTable: (n) => "| a | b |\n|---|---|\n" + "| 1 | 2 |</think>\n".repeat(n / 18),
  markBox: (n) => "★ Insight ─────\n" + "x</think>\n".repeat(n / 10),
  markFence: (n) => "```\n" + "</think>\n".repeat(n / 9) + "```\n",
  markFences: (n) => "```\n</think>\n```\n".repeat(n / 16),
  markOpenFences: (n) => "```ts\n</think>\n".repeat(n / 15),
  markQuoted: (n) => "> ```\n> </think>\n> ```\n".repeat(n / 22),
  prose: (n) => "This is a sentence with a few words. ".repeat(n / 38),
};

/** The processor time this process has used, in milliseconds: other processes taking the machine's time do not count in it. */
const cpuMs = () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

/**
 * How much longer `run` takes on `make(size)` than on `make(size / 4)`: linear
 * is about 4, a square 16. The two sizes are timed in turn, `runs` times each,
 * and the best of each is taken, so a load that slows one run does not move the
 * ratio.
 */
function growth(make: (n: number) => string, run: (text: string) => void, size: number, runs: number): number {
  const small = make(size / 4);
  const large = make(size);
  const best = [Infinity, Infinity];
  for (let i = 0; i < runs; i++) {
    for (const [k, text] of [small, large].entries()) {
      const t = cpuMs();
      run(text);
      best[k] = Math.min(best[k]!, cpuMs() - t);
    }
  }
  // A floor under the small run: a few milliseconds are noise, not a measure.
  return best[1]! / Math.max(best[0]!, 10);
}

const reading = (text: string) => {
  speakChunks(speakableText(text));
};
const wholePath = (text: string) => {
  speakChunks(speakableText(text));
  readAloudChunks(text);
};

describe("time grows with the message, not with its square", () => {
  test.each(Object.entries(SHAPES))("%s: four times the text takes under ten times as long", (_name, make) => {
    expect(growth(make, reading, SMALL, 5)).toBeLessThan(10);
  }, 30_000);
});

describe("a message cut at the limit says so", () => {
  const sentence = "This is a sentence with a few words in it.";
  const long = Array.from({ length: 2000 }, () => sentence).join("\n");

  test("the spoken text ends with the note", () => {
    expect(long.length).toBeGreaterThan(80_000);
    const { chunks, truncated } = readAloudChunks(long);
    expect(truncated).toBe(true);
    expect(chunks.at(-1)).toEndWith(READ_ALOUD_CUT_NOTE);
  });

  test("a short message that was cut, not read to the end, still ends with the note", () => {
    const text = `Before the code.\n\n${F3}\n${"x\n".repeat(60_000)}${F3}\n`;
    const said = speakableText(text);
    expect(said).toBe(`Before the code.\n${READ_ALOUD_CUT_NOTE}`);
    expect(readAloudChunks(text).truncated).toBe(true);
  });

  test("a message that fits has no note, and a message with nothing to say is still empty", () => {
    expect(speakableText("Short.")).toBe("Short.");
    expect(speakableText(`${F3}\n${"x\n".repeat(60_000)}${F3}`)).toBe("");
  });
});

describe("block removal, and the whole reading, are linear on a large message of the shapes a scanner can be fed", () => {
  for (const shape of some(["bareOpeners", "openQuotes", "nestedOpeners", "nestedWithCloser", "quotedClosers", "escapedOpeners", "distinctNames", "insideTagLt", "backtickTags", "fencesAndTags", "leftoverClosers", "manyLeftovers", "bracketMarkers", "bracketCloseOnly", "pairedOpens", "harmonyOpens", "deepseekOpens", "specialTokens", "specialNoEnd", "longNameUnderscores", "longNameColons", "longNameHyphens", "longFamilyName", "manyLongNames", "barNames", "barLeftovers", "barTrailing", "barOpenThenMany", "harmonyNoEnd", "harmonyFunctionHeaders", "dsmlOpens", "dsmlClosed", "dsmlBars", "equalsNames", "kimiOpens", "kimiClosers", "cursorLines", "cursorIndentRun", "cursorBlankRun", "cursorThinking", "zeroWidth", "jsonEscapes", "doubleEscapes", "ampRuns", "strippedHarmony", "ctrlMarkers"], ["nestedOpeners", "leftoverClosers", "pairedOpens", "harmonyOpens", "cursorLines", "strippedHarmony"])) {
    test(shape, () => {
      // The whole path the server takes: the remover, the reading, and the chunks of what is said.
      expect(growth(SHAPES[shape]!, wholePath, BIG, 2)).toBeLessThan(10);
    }, 120_000);
  }
});

describe("one line of `</think>` through the whole path, at 1 MB and 5 MB", () => {
  for (const shape of some(["markSpansTight", "markSpans", "markSpansWords"], ["markSpansTight"])) {
    for (const size of FULL ? [1_000_000, 5_000_000] : [BIG]) {
      test(`${shape} ${size} bytes`, () => {
        expect(SHAPES[shape]!(size).includes("\n")).toBe(false);
        expect(growth(SHAPES[shape]!, wholePath, size, 2)).toBeLessThan(10);
      }, 60_000);
    }
  }
});

describe("the whole reading is linear on a large message of insight headers, code spans and closing tags", () => {
  for (const shape of some(["markSpansTight", "markSpans", "markBrackets", "markPrompt", "markReal", "markRealLines", "markOddRuns", "markTable", "markBox", "markFence", "markFences", "markOpenFences", "markQuoted", "insightNoNewline", "insightTickedNoNewline", "insightFarNewline", "insightNoRule", "insightRuleLast", "spansInLongLine", "openSpansInLongLine", "tickRuns", "tickRunsMixed", "tickRunsDescending", "fenceAfterWordsSpaces", "markStrings", "fenceInfoAttrs", "quotedListLong", "markDoubleSpans", "longIndentedCode", "quotedFences", "mixedFences", "indentedFences", "listFences", "textFences"], ["markSpans", "markOddRuns", "openSpansInLongLine", "fenceAfterWordsSpaces", "fenceInfoAttrs", "markDoubleSpans", "markStrings"])) {
    test(shape, () => {
      expect(growth(SHAPES[shape]!, (text) => void speakableText(text), BIG, 2)).toBeLessThan(10);
    }, 60_000);
  }
});
