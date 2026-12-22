import { describe, expect, test } from "bun:test";
import { formatValue, formatWithCode } from "./format";

// The format codes Excel itself writes: the ones a workbook arrives with.
describe("formatWithCode on codes Excel writes", () => {
  const accounting = '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)';
  test("accounting: padding and fill characters never print, zero takes its own section", () => {
    expect(formatWithCode(1234.5, accounting)).toBe("1,234.50");
    expect(formatWithCode(-1234.5, accounting)).toBe("(1,234.50)");
    expect(formatWithCode(0, accounting)).toBe("-");
  });

  test("a trailing _) pads and prints nothing", () => {
    expect(formatWithCode(1234.5, "#,##0_);(#,##0)")).toBe("1,235");
    expect(formatWithCode(-1234.5, "#,##0_);(#,##0)")).toBe("(1,235)");
    expect(formatWithCode(-1234.5, "#,##0_);[Red](#,##0)")).toBe("(1,235)");
  });

  test("a zero section is used when there are three", () => {
    expect(formatWithCode(0, '0;-0;"zero"')).toBe("zero");
    expect(formatWithCode(3, '0;-0;"zero"')).toBe("3");
    expect(formatWithCode(0, "0;-0")).toBe("0");
  });

  test("escaped characters in a date code read as the character", () => {
    expect(formatWithCode(45297, "yyyy\\-mm\\-dd")).toBe("2024-01-06");
    expect(formatWithCode(45297, "[$-409]d\\-mmm\\-yy;@")).toBe("6-Jan-24");
    expect(formatWithCode(45297.5, "yyyy\\-mm\\-dd\\Thh:mm")).toBe("2024-01-06T12:00");
    expect(formatWithCode(45297, "dd\\.mm\\.yyyy")).toBe("06.01.2024");
  });

  test("a currency symbol inside [$...] is the symbol, in the place the code puts it", () => {
    expect(formatWithCode(1234.5, "#,##0.00\\ [$EUR-407]")).toBe("1,234.50 EUR");
    expect(formatWithCode(1234.5, "[$£-809]#,##0.00")).toBe("£1,234.50");
    expect(formatWithCode(1234.5, "[$€-2] #,##0.00")).toBe("€ 1,234.50");
    expect(formatWithCode(1234.5, "#,##0.00 [$kr-41D]")).toBe("1,234.50 kr");
    expect(formatWithCode(1234.5, "#,##0.00 [$zł-415]")).toBe("1,234.50 zł");
  });

  test("[$-409] names a locale and adds no symbol", () => {
    expect(formatWithCode(1234.5, "[$-409]#,##0.00")).toBe("1,234.50");
  });

  test("text and quoted units still show as written", () => {
    expect(formatWithCode(5, '0" units"')).toBe("5 units");
    expect(formatValue(1234.5, { nf: "custom", code: "#,##0.00_);(#,##0.00)" })).toBe("1,234.50");
  });
});
