// What reading a file costs, counted as work done and not as time or memory. A slow or heavy read is a file
// that makes the reader repeat itself, so each test counts the repeats: how often a long formula is read, how
// often a part is searched for a closing tag, how many options a dropdown puts into the sheet.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { workbookOf } from "../sheetPreview/__tests__/xlsxFixture";
import { readSheetFile, readXlsx, SheetFileError } from "./importFile";

setDefaultTimeout(30_000);
const one = '<row r="1"><c r="A1"><v>1</v></c></row>';
const book = (xml: string) => workbookOf([{ name: "S", xml: `<sheetData>${one}</sheetData>${xml}` }]);

/** Runs `run` while counting the calls of a String method that match `count`. */
async function counting(method: "slice" | "indexOf", count: (self: string, args: unknown[]) => boolean, run: () => Promise<unknown>): Promise<number> {
  let n = 0;
  const real = String.prototype[method];
  String.prototype[method] = function (this: string, ...args: unknown[]) {
    if (count(this, args)) n++;
    return (real as (...a: unknown[]) => unknown).apply(this, args);
  } as never;
  try {
    await run();
  } finally {
    String.prototype[method] = real as never;
  }
  return n;
}

describe("a shared formula copied down a sheet", () => {
  const master = "B1+".repeat(1_000) + "B1";
  const sheet = (copies: number) => {
    let rows = `<row r="1"><c r="A1"><f t="shared" ref="A1:A${copies}" si="0">${master}</f><v>1</v></c></row>`;
    for (let r = 2; r <= copies; r++) rows += `<row r="${r}"><c r="A${r}"><f t="shared" si="0"/><v>1</v></c></row>`;
    return workbookOf([{ name: "S", xml: `<sheetData>${rows}</sheetData>` }]);
  };
  // The tokenizer cuts what is left of a formula at each token, with one-argument slices: reading a formula once is about as many cuts as it has tokens.
  const cuts = (bytes: Uint8Array) => counting("slice", (self, args) => args.length === 1 && self.length >= 1_000, () => readXlsx(bytes));

  test("each copy is the master moved down, and the master is read once", async () => {
    const [table] = await readXlsx(sheet(150));
    expect(table.grid[0][0]).toBe(`=${master}`);
    expect(table.grid[149][0]).toBe(`=${"B150+".repeat(1_000)}B150`);
    const once = await cuts(sheet(2));
    const many = await cuts(sheet(150));
    expect(once).toBeGreaterThan(1_000);
    // Every copy adds the one slice that takes the = off its result, and nothing of the master's reading.
    expect(many).toBeLessThan(once + 400);
  });

  test("many different masters are not all held read: past 250,000 characters the ones held are let go", async () => {
    // 80 masters of 4,000 characters, then a copy of each, twice over: all 80 held read would answer the second round without reading.
    const n = 80;
    const text = (i: number) => `${"B1+".repeat(1_333)}C${i + 1}`;
    const round = (k: number, cell: (i: number) => string) => Array.from({ length: n }, (_, i) => `<row r="${k * n + i + 1}"><c r="A${k * n + i + 1}">${cell(i)}</c></row>`).join("");
    const copy = (i: number) => `<f t="shared" si="${i}"/>`;
    const bytes = workbookOf([{ name: "S", xml: `<sheetData>${round(0, (i) => `<f t="shared" ref="A1:A9" si="${i}">${text(i)}</f>`)}${round(1, copy)}${round(2, copy)}</sheetData>` }]);
    const [table] = await readXlsx(bytes);
    expect(table.grid[2 * n][0]).toBe(`=${`B${2 * n + 1}+`.repeat(1_333)}C${2 * n + 1}`);
    expect(table.grid[3 * n - 1][0]).toBe(`=${`B${2 * n + 1}+`.repeat(1_333)}C${3 * n}`);
    // About 2,666 cuts read one master: once each is 213,000, and both rounds read again are twice that.
    expect(await cuts(bytes)).toBeGreaterThan(300_000);
  });

  test("a few masters used over and over are read once each, after many used once have filled what is held", async () => {
    // 70 masters of 4,000 characters, each copied once, pass 250,000 at the 63rd and let go of what is held. The 10 masters after them,
    // copied 20 times each in turn, then fit in what is held: 80 readings. If the count of what is held were not started over at the
    // letting go, it would stay past 250,000, and every reading would let go of all the others: all 200 turns would read again.
    const text = (i: number) => `${"B1+".repeat(1_333)}C${i + 1}`;
    const master = (i: number, at: string, ref: string) => `<c r="${at}"><f t="shared" ref="${ref}" si="${i}">${text(i)}</f></c>`;
    const copy = (i: number, at: string) => `<c r="${at}"><f t="shared" si="${i}"/></c>`;
    const col = (i: number) => String.fromCharCode(65 + i);
    const once = Array.from({ length: 70 }, (_, i) => `<row r="${i + 1}">${master(i, `A${i + 1}`, `A${i + 1}:B${i + 1}`)}${copy(i, `B${i + 1}`)}</row>`);
    const hot = Array.from({ length: 10 }, (_, i) => master(100 + i, `${col(i)}71`, `${col(i)}71:${col(i)}91`)).join("");
    const turns = Array.from({ length: 20 }, (_, t) => `<row r="${72 + t}">${Array.from({ length: 10 }, (_, i) => copy(100 + i, `${col(i)}${72 + t}`)).join("")}</row>`);
    const bytes = workbookOf([{ name: "S", xml: `<sheetData>${once.join("")}<row r="71">${hot}</row>${turns.join("")}</sheetData>` }]);
    const [table] = await readXlsx(bytes);
    expect(table.grid[90][9]).toBe(`=${"B21+".repeat(1_333)}C130`);
    // One reading of a master, with one copy: its cuts, and a cut or two more.
    const one = await cuts(workbookOf([{ name: "S", xml: `<sheetData><row r="1">${master(0, "A1", "A1:A2")}</row><row r="2">${copy(0, "A2")}</row></sheetData>` }]));
    expect(one).toBeGreaterThan(2_000);
    expect(await cuts(bytes)).toBeLessThan(one * 90);
  });

  test("a copy that does not fit in the workbook's text is refused, as the one before it was not", async () => {
    // 10,000 characters a copy, against a budget of 100 million.
    const long = "B1+".repeat(3_333) + "B1";
    const rows = (n: number) => Array.from({ length: n }, (_, i) => (i ? `<row r="${i + 1}"><c r="A${i + 1}"><f t="shared" si="0"/></c></row>` : `<row r="1"><c r="A1"><f t="shared" ref="A1:A${n}" si="0">${long}</f></c></row>`)).join("");
    const text = (n: number) => workbookOf([{ name: "S", xml: `<sheetData>${rows(n)}</sheetData>` }]);
    expect((await readXlsx(text(50)))[0].grid).toHaveLength(50);
    const e = await readXlsx(text(50), 49 * 10_000).then(() => null, (err: unknown) => err);
    expect(e).toBeInstanceOf(SheetFileError);
    expect((e as SheetFileError).message).toContain("text");
  });
});

describe("copies of a formula shorter than Excel's longest", () => {
  // A copy is text the file never wrote: a 3,000-character master is 3,000 or more characters for each copy (all well under the 8,192 a formula may have), so each is spent from the workbook's text.
  const copies = (n: number) => {
    const rows = Array.from({ length: n }, (_, i) => (i ? `<row r="${i + 1}"><c r="A${i + 1}"><f t="shared" si="0"/></c></row>` : `<row r="1"><c r="A1"><f t="shared" ref="A1:A${n}" si="0">${"B1+".repeat(1_000)}B1</f></c></row>`)).join("");
    return workbookOf([{ name: "S", xml: `<sheetData>${rows}</sheetData>` }]);
  };

  test("are refused when their text passes the workbook's budget, and read when it fits", async () => {
    // 90 copies are under 400,000 characters, which fit in 600,000. 200 are over 600,000, which do not fit in 300,000.
    expect((await readXlsx(copies(90), 600_000))[0].grid).toHaveLength(90);
    const e = await readXlsx(copies(200), 300_000).then(() => null, (err: unknown) => err);
    expect(e).toBeInstanceOf(SheetFileError);
    expect((e as SheetFileError).code).toBe("too-large");
    expect((e as SheetFileError).message).toContain("text");
  });

  test("of an ordinary length are free: 50,000 rows of ten 200-character formulas are a file people have", async () => {
    // 504 characters at most (row 200), 200 times, against room for one.
    const rows = Array.from({ length: 200 }, (_, i) => (i ? `<row r="${i + 1}"><c r="A${i + 1}"><f t="shared" si="0"/></c></row>` : `<row r="1"><c r="A1"><f t="shared" ref="A1:A200" si="0">${"B1+".repeat(100)}B1</f></c></row>`)).join("");
    const [table] = await readXlsx(workbookOf([{ name: "S", xml: `<sheetData>${rows}</sheetData>` }]), 600);
    expect(table.grid[199][0]).toBe(`=${"B200+".repeat(100)}B200`);
  });
});

describe("a tag the file never closes", () => {
  const searches = (xml: string, closer: string) => counting("indexOf", (_s, args) => args[0] === closer, () => readXlsx(book(xml)));

  test("dropdown rules read to the end of the part once, not once for each open tag", async () => {
    const open = '<dataValidation type="date" sqref="A1">';
    expect(await searches(`<dataValidations>${open.repeat(20_000)}</dataValidations>`, "</dataValidation>")).toBe(1);
    const [table] = await readXlsx(book(`<dataValidations>${open.repeat(20_000)}</dataValidations>`));
    expect(table.dates).toHaveLength(20_000);
  });

  test("conditional formats and their rules read to the end once", async () => {
    const cf = '<conditionalFormatting sqref="A1"><cfRule type="containsBlanks">';
    expect(await searches(cf.repeat(20_000), "</conditionalFormatting>")).toBe(1);
    const rules = '<cfRule type="containsBlanks">'.repeat(20_000);
    expect(await searches(`<conditionalFormatting sqref="A1">${rules}</conditionalFormatting>`, "</cfRule>")).toBe(1);
  });

  test("a tag left open runs into the next one that closes, as it always has", async () => {
    const [table] = await readXlsx(book('<dataValidations><dataValidation type="list" sqref="A1"><dataValidation type="date" sqref="B1"><formula1>"a,b"</formula1></dataValidation><dataValidation type="list" sqref="C1"/></dataValidations>'));
    expect(table.lists).toEqual([{ rect: { c0: 1, r0: 1, c1: 1, r1: 1 }, values: ["a", "b"], strict: false }]);
    const [cf] = await readXlsx(book('<conditionalFormatting sqref="A1"><cfRule type="containsBlanks"><cfRule type="notContainsBlanks"></cfRule></conditionalFormatting><conditionalFormatting sqref="B1"><cfRule type="containsBlanks"/>'));
    expect(cf.conds?.map((c) => c.rule)).toEqual(["empty"]);
  });

  test("closed tags still read in order, with what follows them", async () => {
    const dv = (sq: string, list: string) => `<dataValidation type="list" sqref="${sq}"><formula1>"${list}"</formula1></dataValidation>`;
    const [table] = await readXlsx(book(`<dataValidations>${dv("A1", "a,b")}${dv("B2:C3", "x")}</dataValidations>`));
    expect(table.lists?.map((l) => l.values)).toEqual([["a", "b"], ["x"]]);
  });
});

describe("one dropdown over many ranges", () => {
  // Each range of a dropdown is a dropdown of its own in the sheet, with its own copy of the list: the options a file asks for are its ranges times its list.
  const lists = (ranges: number, options: number) => {
    const sqref = Array.from({ length: ranges }, (_, i) => `A${i + 1}`).join(" ");
    const list = Array.from({ length: options }, (_, i) => `v${i}`).join(",");
    return book(`<dataValidations><dataValidation type="list" sqref="${sqref}"><formula1>"${list}"</formula1></dataValidation></dataValidations>`);
  };

  test("stops at 4,000,000 placed options, one range either side of the count", async () => {
    expect((await readXlsx(lists(4_000, 1_000)))[0].lists).toHaveLength(4_000);
    const e = await readXlsx(lists(4_001, 1_000)).then(() => null, (err: unknown) => err);
    expect(e).toBeInstanceOf(SheetFileError);
    expect((e as SheetFileError).code).toBe("too-large");
    expect((e as SheetFileError).message).toContain("dropdown options");
  });

  test("30 choices on each of 34,000 rows are a file people have", async () => {
    expect((await readXlsx(lists(34_000, 30)))[0].lists).toHaveLength(34_000);
  });

  test("across the workbook, the ranges of every dropdown count", async () => {
    const two = workbookOf([
      { name: "S", xml: `<sheetData>${one}</sheetData><dataValidations><dataValidation type="list" sqref="${Array.from({ length: 3_600 }, (_, i) => `A${i + 1}`).join(" ")}"><formula1>"${Array.from({ length: 1_000 }, (_, i) => `v${i}`).join(",")}"</formula1></dataValidation></dataValidations>` },
      { name: "T", xml: `<sheetData>${one}</sheetData><dataValidations><dataValidation type="list" sqref="${Array.from({ length: 401 }, (_, i) => `A${i + 1}`).join(" ")}"><formula1>"${Array.from({ length: 1_000 }, (_, i) => `v${i}`).join(",")}"</formula1></dataValidation></dataValidations>` },
    ]);
    const e = await readXlsx(two).then(() => null, (err: unknown) => err);
    expect((e as SheetFileError).message).toContain("dropdown options");
  });
});

describe("a delimited file with one huge field", () => {
  const big = "x".repeat(3_000_000);
  const read = async (text: string) => (await readSheetFile(new File([text], "a.csv")))[0].grid;

  test("keeps the field whole, quoted or not, whatever ends its lines", async () => {
    for (const eol of ["\n", "\r\n", "\r"]) {
      for (const field of [big, `"${big}"`]) {
        const grid = await read(`a,b${eol}${field},c${eol}d,e${eol}`);
        expect(grid.map((r) => r.map((v) => v.length))).toEqual([[1, 1], [big.length, 1], [1, 1]]);
      }
    }
  });
});
