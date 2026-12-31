// How `cast trigger show`, `ls` and `log` give a trigger's last report. The report can hold names and quoted words, which would then
// stand in whatever thread ran the command, so by default show says only how long it is and when it was written;
// --report prints the text. A failed run's text is its report too (the server writes it to the same field).
import { MONTHS, wallClock } from "@codecast/shared/time";

/** The last run's report as a length and a time, never its words; null when the run left none. */
export function lastRunReport(row: { last_run_summary?: unknown; last_run_at?: unknown }): { length: number; at: number | null } | null {
  const text = row.last_run_summary;
  if (typeof text !== "string" || !text) return null;
  return { length: text.length, at: typeof row.last_run_at === "number" ? row.last_run_at : null };
}

/** "Dec 27 21:14 UTC". */
function utcStamp(at: number): string {
  const w = wallClock(at, "UTC");
  return `${MONTHS[w.month - 1]} ${w.day} ${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")} UTC`;
}

/** "1,240 characters, Dec 27 21:14 UTC": the report's size and time, without its words; null when there is none. */
export function reportSize(row: { last_run_summary?: unknown; last_run_at?: unknown }): string | null {
  const report = lastRunReport(row);
  if (!report) return null;
  return `${report.length.toLocaleString("en-US")} characters${report.at === null ? "" : `, ${utcStamp(report.at)}`}`;
}

/** The text lines show prints for the report, under its "last run" line: the report itself with --report, else one line saying its size. */
export function showReportLines(row: { last_run_summary?: unknown; last_run_at?: unknown }, withReport: boolean): string[] {
  const size = reportSize(row);
  if (!size) return [];
  return withReport ? [`            ${row.last_run_summary}`] : [`  report    ${size}; --report prints it`];
}

/** What `cast trigger log` prints for the report: the text with --report, else one line saying its size. */
export function logReportLines(row: { last_run_summary?: unknown; last_run_at?: unknown }, withReport: boolean): string[] {
  const size = reportSize(row);
  if (!size) return [];
  return [withReport ? String(row.last_run_summary) : `Report: ${size}; --report prints it`];
}

/** The report line under one row of `ls --long`, unstyled: its first 80 characters with --report, else its size. */
export function lsReportLine(row: { last_run_summary?: unknown; last_run_at?: unknown }, withReport: boolean): string | null {
  const size = reportSize(row);
  if (!size) return null;
  return withReport ? `last: ${String(row.last_run_summary).slice(0, 80)}` : `last report: ${size}`;
}

/** The row show --json prints: every field as the server sent it, plus last_run_report; the report's text only with --report. */
export function showTriggerJson<T extends { last_run_summary?: unknown; last_run_at?: unknown }>(row: T, withReport: boolean): Record<string, unknown> {
  const last_run_report = lastRunReport(row);
  if (withReport) return { ...row, last_run_report };
  const { last_run_summary: _text, ...rest } = row;
  return { ...rest, last_run_report };
}
