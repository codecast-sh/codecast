import { describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { detectSeparator, parseDelimited, parseTable, type DelimitedCap } from "./delimited";

describe("separator detection", () => {
  test("a separator inside quotes is part of a value, not a column break", () => {
    expect(parseTable('"a, b, c";x\n1;2')).toEqual([["a, b, c", "x"], ["1", "2"]]);
    expect(parseTable('"a\tb",c\n1,2')).toEqual([["a\tb", "c"], ["1", "2"]]);
  });

  test("a sep= first line names the separator and is not data", () => {
    expect(parseTable("sep=;\na;b\n1;2")).toEqual([["a", "b"], ["1", "2"]]);
    expect(parseTable("sep=|\r\na|b\r\n1|2\r\n")).toEqual([["a", "b"], ["1", "2"]]);
    expect(detectSeparator("sep=;\na;b").start).toBe(6);
  });

  test("a quote opens a field only where a field starts", () => {
    expect(parseTable("Screen 24\";price;qty\nDell;1,5;2\n")).toEqual([["Screen 24\"", "price", "qty"], ["Dell", "1,5", "2"]]);
    expect(detectSeparator("Size 5\"\tprice").sep).toBe("\t");
    expect(detectSeparator("a;b;5\" x\n1,2,3").sep).toBe(";");
    expect(detectSeparator("it's;b\n1,2").sep).toBe(";");
    expect(detectSeparator("\"a\nx\";b;c\n1,2,3").sep).toBe(";");
    expect(detectSeparator("a;\"b,\"\"c,d\";e\n").sep).toBe(";");
    expect(detectSeparator("Sep=notes\na,b").start).toBe(0);
  });

  test("a quote that never closes ends the read at a bound, not at the end of the file", () => {
    const text = "a;\"" + "x,y,z\n".repeat(200_000);
    const t0 = performance.now();
    expect(detectSeparator(text).sep).toBe(";");
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("the plain cases still hold", () => {
    expect(parseTable("a\tb,c\n1\t2")).toEqual([["a", "b,c"], ["1", "2"]]);
    expect(parseTable("a;b\r\n1,5;2")).toEqual([["a", "b"], ["1,5", "2"]]);
    expect(parseTable("a,b\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("a capped read", () => {
  test("keeps the part that fits and counts the whole", () => {
    const text = Array.from({ length: 50 }, (_, r) => Array.from({ length: 20 }, (_, c) => `${r}.${c}`).join(",")).join("\n") + "\n\n\n";
    const cap = { rows: 5, cols: 3 } as { rows: number; cols: number; stats?: { rows: number; cols: number } };
    const rows = parseDelimited(text, ",", cap);
    expect(rows).toHaveLength(5);
    expect(rows[4]).toEqual(["4.0", "4.1", "4.2"]);
    // Trailing blank lines are not rows of the file.
    expect(cap.stats).toEqual({ rows: 50, cols: 20 });
  });

  test("a file of nothing but separators holds one row of cells, not millions of arrays", () => {
    const cap = { rows: 5, cols: 3 } as { rows: number; cols: number; stats?: { rows: number; cols: number } };
    const rows = parseDelimited(",".repeat(200_000), ",", cap);
    expect(rows).toEqual([["", "", ""]]);
    expect(cap.stats).toEqual({ rows: 0, cols: 0 });
  });

  test("a column counts when a field in it holds something, not when a line is padded out to it", () => {
    const cap = { rows: 5, cols: 3 } as { rows: number; cols: number; stats?: { rows: number; cols: number } };
    parseDelimited("a,b\n1,2,,,,,,,\n,,,,,,,,,,,,,,,,,\n", ",", cap);
    expect(cap.stats).toEqual({ rows: 2, cols: 2 });
    parseDelimited("a,b\n,,,,x\n", ",", cap);
    expect(cap.stats).toEqual({ rows: 2, cols: 5 });
  });

  test("with no cap the read is the one it always was", () => {
    expect(parseDelimited('a,"b,c"\n1,2\n', ",")).toEqual([["a", "b,c"], ["1", "2"]]);
  });
});

describe("a field is cut out whole", () => {
  // What a read does is counted: the turns it takes follow the fields and the quoted runs, never the characters, so a
  // 47 MB field is a handful of steps and not 47 million appended characters (a gigabyte and a half of string objects).
  const big = "x".repeat(2_000_000);
  const read = (text: string, sep = ",") => {
    const cap: DelimitedCap = { rows: 100, cols: 100 };
    const rows = parseDelimited(text, sep, cap);
    return { rows, steps: cap.steps ?? Infinity };
  };

  test("one huge field, plain or quoted, takes a few steps", () => {
    for (const text of [`a,b\n${big},c\nd,e\n`, `a,b\n"${big}",c\nd,e\n`, `a,b\r${big},c\rd,e\r`, `a,b\r\n"${big}",c\r\nd,e\r\n`]) {
      const { rows, steps } = read(text);
      expect(rows.map((r) => r.map((v) => v.length))).toEqual([[1, 1], [big.length, 1], [1, 1]]);
      expect(steps).toBeLessThan(30);
    }
  });

  test("a quoted field with a quote every few characters takes a step for each quoted run, not each character", () => {
    const { rows, steps } = read(`"${'ab""'.repeat(1_000)}",z`);
    expect(rows[0][0]).toBe('ab"'.repeat(1_000));
    expect(steps).toBeLessThan(1_100);
  });

  test("a huge field is one string, not a rope with a cell for each character it was built from", () => {
    // A field made by adding a character at a time is a rope until something reads it whole, and the rows keep it that long.
    const field = "x".repeat(1_000_000);
    for (const text of [`a,b\n${field},c\n`, `a,b\n"${field}",c\n`, `a,b\r\n"${field}",c\r\n`]) {
      Bun.gc(true);
      const before = heapStats().objectCount;
      const rows = parseDelimited(text, ",");
      Bun.gc(true);
      const made = heapStats().objectCount - before;
      expect(rows[1][0]).toHaveLength(field.length);
      expect(made).toBeLessThan(5_000);
    }
  });

  // What each of these reads as is what the read has always made of it.
  const odd: Array<[string, string, string[][]]> = [
    ['a,"b"\n', ",", [["a", "b"]]],
    ['a,"b""c",d', ",", [["a", 'b"c', "d"]]],
    ['"a""",b', ",", [['a"', "b"]]],
    ['"""",x', ",", [['"', "x"]]],
    ['"abc', ",", [['"abc']]],
    ['a,"bc', ",", [["a", '"bc']]],
    ['"a"b,c', ",", [['"a"b', "c"]]],
    ['a"b,c"d', ",", [['a"b', 'c"d']]],
    ['"a\nb",c\r\n"d\r\ne",f', ",", [["a\nb", "c"], ["d\ne", "f"]]],
    ["a\rb\r\nc\nd\r", ",", [["a"], ["b"], ["c"], ["d"]]],
    ["a,b\r\n\r\nc", ",", [["a", "b"], [""], ["c"]]],
    ['"",""', ",", [["", ""]]],
    [",,\n,", ",", [["", "", ""], ["", ""]]],
    ['a;"b;c";d', ";", [["a", "b;c", "d"]]],
    ['a\t"b\tc"\td', "\t", [["a", "b\tc", "d"]]],
    ['"a",\n', ",", [["a", ""]]],
    ['x\n"unclosed,y\nz', ",", [["x"], ['"unclosed', "y"], ["z"]]],
    ['"a"\r"b"', ",", [["a"], ["b"]]],
    ['say "hi",24"\n', ",", [['say "hi"', '24"']]],
    ['"a""', ",", [['"a""']]],
    ['"', ",", [['"']]],
    ['a,"', ",", [["a", '"']]],
    ['"a" ,b', ",", [['"a" ', "b"]]],
    ["\n\n", ",", [[""], [""]]],
    ["a\n\n", ",", [["a"], [""]]],
  ];
  test.each(odd)("%j with %j reads as %j", (text, sep, expected) => {
    expect(parseDelimited(text, sep)).toEqual(expected);
  });
});
