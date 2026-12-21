// `cast viewed`: which session each of the signed-in person's devices had
// open, and when (convex sessionViews.viewedSince), across every workspace.
// The companion of `cast typed`: times are unix seconds, and no title or text
// leaves the server. A script reads it and fails closed, so any refusal or
// network failure exits non-zero.
import type { Command } from "commander";
import type { PublishDeps } from "./castApi.js";
import { JSON_OPTION, fail, postOrFail } from "./externalDataCli.js";
import { parseAnsweredSince } from "./decideStale.js";

export type ViewCloseReason = "change" | "blur" | "hidden" | "stale" | "idle";

export interface ViewedRow {
  at: number;
  until: number | null;
  /** Why the view ended; null while it is open. */
  closed_by: ViewCloseReason | null;
  session: string;
  conversation_id: string;
  surface: string;
}

export interface ViewedPage {
  views: ViewedRow[];
  next: string | null;
}

export interface ViewedReport {
  now: number;
  since: number;
  views: ViewedRow[];
}

const secs = (ms: number) => Math.floor(ms / 1000);

/** Every page of the window, oldest first, with times in unix seconds. */
export async function readViewed(read: (body: Record<string, unknown>) => Promise<ViewedPage>, sinceMs: number, nowMs: number): Promise<ViewedReport> {
  const views: ViewedRow[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await read({ since: sinceMs, ...(cursor !== undefined ? { cursor } : {}) });
    if (!page || !Array.isArray(page.views)) throw new Error("the server answered without a list of views");
    for (const v of page.views) views.push({ ...v, at: secs(v.at), until: v.until === null ? null : secs(v.until) });
    if (page.next === null || page.next === undefined) break;
    cursor = page.next;
  }
  return { now: secs(nowMs), since: secs(sinceMs), views };
}

export function formatViewed(report: ViewedReport): string {
  if (report.views.length === 0) return "No session open on any device in this window.";
  const time = (s: number) => new Date(s * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return report.views
    .map((v) => {
      const span = v.until === null ? "open" : `${Math.max(0, v.until - v.at)}s, ${v.closed_by ?? "closed"}`;
      return `${time(v.at)}  ${v.session}  ${v.surface.padEnd(7)}  ${span}`;
    })
    .join("\n");
}

export function registerViewedCommand(program: Command, deps: PublishDeps): void {
  program
    .command("viewed")
    .description("Which session each of your devices had open, and when, on every workspace: time, session and device, no text")
    .requiredOption("--since <time>", "Window start: 30m, 3h, 24h, 7d, epoch ms, or an ISO date")
    .option(...JSON_OPTION)
    .addHelpText("after", `
A view is a stretch a focused, visible window (desktop app or browser) or the
phone app's foregrounded session screen showed one session. closed_by says how
it ended: change (another session or none), blur (the window lost focus),
hidden (the tab, window or app went out of sight), idle (no input for 20
minutes; until is the last input) or stale (the device stopped reporting;
until is its last report). until and closed_by are null while it is open.
Views that began in the window are listed, oldest first. Kept for 120 days.

  cast viewed --since 3h --json
  {"now":1795390000,"since":1795379200,"views":[{"at":1795389100,"until":1795389340,"closed_by":"blur","session":"jx7d2e1","conversation_id":"…","surface":"desktop"}]}`)
    .action(async (o: { since: string; json?: boolean }) => {
      const now = Date.now();
      const since = parseAnsweredSince(o.since, now);
      if (since === null || since > now) fail("--since takes a window like 3h, 24h or 7d (or epoch ms, or an ISO date)");
      let report: ViewedReport;
      try {
        report = await readViewed((body) => postOrFail(deps, "/cli/viewed", body, { read: true }), since, now);
      } catch (err) {
        fail(`cast viewed: ${err instanceof Error ? err.message : String(err)}`);
      }
      console.log(o.json ? JSON.stringify(report) : formatViewed(report));
    });
}
