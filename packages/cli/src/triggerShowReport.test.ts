import { describe, expect, test } from "bun:test";
import { lastRunReport, showReportLines, showTriggerJson } from "./triggerShowReport.js";

// `cast trigger show` gives the last run's report as its length and date; --report prints the text. Invented words only.

const AT = Date.UTC(2026, 11, 27, 21, 14, 30);
const REPORT = "Checked the invented queue: 3 items, all filed under the made-up project.".repeat(17);
const row = (extra: Record<string, unknown> = {}) => ({ _id: "k".repeat(32), short_id: "tr-7", title: "Invented check", prompt: "Look at the invented queue", last_run_at: AT, last_run_summary: REPORT, ...extra });

describe("the report's length and date", () => {
  test("counts characters and keeps the run's time", () => {
    expect(lastRunReport(row())).toEqual({ length: REPORT.length, at: AT });
  });
  test("none when the last run left no report", () => {
    expect(lastRunReport(row({ last_run_summary: undefined }))).toBeNull();
    expect(lastRunReport(row({ last_run_summary: "" }))).toBeNull();
  });
});

describe("text", () => {
  test("without --report: one line with the length, the UTC date and the flag, never the text", () => {
    const lines = showReportLines(row(), false);
    expect(lines).toEqual([`  report    ${REPORT.length.toLocaleString("en-US")} characters, Dec 27 21:14 UTC; --report prints it`]);
    expect(lines.join("\n")).not.toContain("made-up project");
  });
  test("with --report: the text as before", () => {
    expect(showReportLines(row(), true)).toEqual([`            ${REPORT}`]);
  });
  test("no report, no line", () => {
    expect(showReportLines(row({ last_run_summary: undefined }), false)).toEqual([]);
    expect(showReportLines(row({ last_run_summary: undefined }), true)).toEqual([]);
  });
  test("a failed run's text counts as its report", () => {
    const failed = row({ last_run_failed: true, last_run_summary: "Failed: the invented step timed out" });
    expect(showReportLines(failed, false)).toEqual(["  report    35 characters, Dec 27 21:14 UTC; --report prints it"]);
    expect(showReportLines(failed, true)).toEqual(["            Failed: the invented step timed out"]);
  });
});

describe("--json", () => {
  test("without --report: no report text, its length and date instead; every other field as it was", () => {
    const out = showTriggerJson(row({ last_run_failed: true }), false);
    expect("last_run_summary" in out).toBe(false);
    expect(out.last_run_report).toEqual({ length: REPORT.length, at: AT });
    const { last_run_summary: _text, ...rest } = row({ last_run_failed: true });
    expect(out).toEqual({ ...rest, last_run_report: { length: REPORT.length, at: AT } });
    expect(JSON.stringify(out)).not.toContain("made-up project");
  });
  test("with --report: the text as before, and the length and date too", () => {
    expect(showTriggerJson(row(), true)).toEqual({ ...row(), last_run_report: { length: REPORT.length, at: AT } });
  });
  test("no report: last_run_report is null", () => {
    expect(showTriggerJson(row({ last_run_summary: undefined }), false).last_run_report).toBeNull();
  });
});

describe("ls --long", () => {
  test("the size without --report, the first 80 characters with it, nothing without a report", async () => {
    const { lsReportLine } = await import("./triggerShowReport.js");
    expect(lsReportLine(row(), false)).toBe(`last report: ${REPORT.length.toLocaleString("en-US")} characters, Dec 27 21:14 UTC`);
    expect(lsReportLine(row(), true)).toBe(`last: ${REPORT.slice(0, 80)}`);
    expect(lsReportLine(row({ last_run_summary: undefined }), false)).toBeNull();
  });
});
