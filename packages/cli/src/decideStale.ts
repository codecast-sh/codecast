// `cast decide stale` (pl-1239, ct-111802): per local day, how many of a person's decision cards were stale, by kind,
// with their ids. The rules are shared/contracts/staleCards.ts; the server reads one day at a time.
import { STALE_KINDS, staleDays, type StaleCard, type StaleDay, type StaleKind } from "@codecast/shared/contracts/staleCards";

const DAY = 86_400_000;
const KIND_WORDS: Record<StaleKind, string> = {
  reasked: "re-asked after approval, with no new reason",
  dismissed_settled: "dismissed after it was settled elsewhere",
  pending_on_closed_task: "waiting on a done or dropped task",
  time_passed: "waiting past the time it gave for an answer",
  hidden_waiting: "hidden while its run waits",
};
const KIND_HEAD: Record<StaleKind, string> = { reasked: "Re-asked", dismissed_settled: "Settled", pending_on_closed_task: "Task closed", time_passed: "Time passed", hidden_waiting: "Hidden" };

export type StaleReport = { person: string | null; since: number; now: number; read: number; days: StaleDay[] };

/** Read the person's stale cards from `since` to now, one window a day plus the cards still waiting. */
export async function readStaleCards(call: (body: Record<string, unknown>) => Promise<any>, since: number, user: string | undefined, now = Date.now()): Promise<StaleReport> {
  const stale = new Map<string, StaleCard>();
  let person: string | null = null;
  let read = 0;
  const take = (r: any) => {
    person = r.person?.name ?? person;
    read += r.read ?? 0;
    for (const s of (r.stale ?? []) as StaleCard[]) stale.set(`${s.id}:${s.kind}`, s);
  };
  take(await call({ user, from: 0, to: 0, pending: true, time_passed: true }));
  for (let from = since; from < now; from += DAY) take(await call({ user, from, to: Math.min(from + DAY, now), time_passed: true }));
  return { person, since, now, read, days: staleDays([...stale.values()], since, now) };
}

/** A `--since` or `--answered-since` value: epoch ms, an ISO time, or a span back from now (30m, 24h, 7d). */
export function parseAnsweredSince(value: string, now: number = Date.now()): number | null {
  const v = value.trim();
  if (/^\d{11,}$/.test(v)) return Number(v);
  const span = v.match(/^(\d+)(m|h|d)$/);
  if (span) return now - Number(span[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[span[2] as "m" | "h" | "d"];
  const at = Date.parse(v);
  return Number.isFinite(at) ? at : null;
}

/** `cast decide stale [--since 7d] [--user <person>] [--json]`. */
export async function showStale(call: (body: Record<string, unknown>) => Promise<any>, options: { since?: string; user?: string; json?: boolean }): Promise<void> {
  const since = parseAnsweredSince(String(options.since ?? "7d"));
  if (since === null) throw new Error(`--since ${options.since}: give epoch ms, an ISO time, or 30m/24h/7d.`);
  const report = await readStaleCards(call, since, typeof options.user === "string" ? options.user : undefined);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatStaleReport(report));
}

/** The table, newest day first, then each day's cards by kind. */
export function formatStaleReport(r: StaleReport): string {
  const head = ["Day", "Stale", ...STALE_KINDS.map((k) => KIND_HEAD[k])];
  const rows = [...r.days].reverse().map((d) => [d.day, String(d.total), ...STALE_KINDS.map((k) => String(d.kinds[k].length))]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ").trimEnd();
  const out = [`Stale decision cards for ${r.person ?? "you"}, by local day (${r.read} cards read):`, line(head), ...rows.map(line)];
  const detail = [...r.days].reverse().filter((d) => d.total > 0);
  if (detail.length) out.push("");
  for (const d of detail) {
    out.push(`${d.day}:`);
    for (const k of STALE_KINDS) if (d.kinds[k].length) out.push(`  ${KIND_WORDS[k]}: ${d.kinds[k].join(" ")}`);
  }
  out.push("", "Hidden counts only today: whether a card was hidden on an earlier day is not recorded.");
  return out.join("\n");
}
