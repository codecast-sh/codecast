import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { QueueJob, QueueMachine } from "@codecast/convex/convex/workQueue";
import { WaitingJobs, WorkQueueSection } from "./WorkQueue";
import type { WorkQueueView } from "./types";

// The typecheck asks a machine holds, as /resources lists them under "Waiting
// on <machine>": in the order the machine serves them (the server keeps the
// daemon's order), each with its project, the asking session, its priority's
// rank and how long it has waited.

const NOW = 1_700_000_000_000;
const job = (project: string, minutes: number, session: QueueJob["session"] = null): QueueJob => ({ kind: "typecheck", project, at: NOW - minutes * 60_000, session });
const machine = (device_id: string, jobs: QueueJob[]): QueueMachine => ({ device_id, name: device_id, working: 0, room: { state: "full", free: null } as any, jobs });
const ranked = (title: string, rank: number) => ({ id: `conv-${title}`, short_id: null, title, priority: { id: `pri-${rank}`, title: `Priority ${rank}`, rank, workspace: "user:u1" } });
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const draw = (el: React.ReactElement) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);

const mac = machine("jb-m5-max", [
  job("web", 4, ranked("Change Requests admin build", 1)),
  job("cli", 9, { id: "conv-b", short_id: null, title: "Body insertion investigation", priority: null }),
  job("mobile", 2),
]);

test("each machine's asks, in served order, with project, session, rank and wait", () => {
  const html = draw(<WaitingJobs machines={[mac, machine("nose", [])]} now={NOW} />);
  const words = text(html);
  expect(words).toContain("Waiting on jb-m5-max 3 served in priority order");
  expect(words).not.toContain("Waiting on nose");
  expect(words).not.toMatch(/local CI/i);
  const rows = [...html.matchAll(/<li[^>]*data-waiting-job="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g)].map((m) => [m[1], text(m[2])]);
  expect(rows.map((r) => r[0])).toEqual(["web", "cli", "mobile"]);
  expect(rows[0][1]).toMatch(/^1st Typecheck · web for Change Requests admin build .*#1.* waiting 4m$/);
  expect(rows[1][1]).toBe("2nd Typecheck · cli for Body insertion investigation no priority waiting 9m");
  // An ask from no session (or one the viewer may not read) names none.
  expect(rows[2][1]).toBe("3rd Typecheck · mobile no priority waiting 2m");
  expect(html).toContain('href="/conversation/conv-Change Requests admin build"');
});

test("nothing draws when no machine holds an ask", () => {
  expect(draw(<WaitingJobs machines={[machine("jb-m5-max", []), machine("nose", [])]} now={NOW} />)).toBe("");
});

const view = (machines: QueueMachine[]): WorkQueueView => ({ rows: [], machines: new Map(machines.map((m) => [m.device_id, m])), onMove: () => {}, onStartNow: async () => null });

test("one machine's view lists only that machine's asks; all machines lists each", () => {
  const other = machine("jb-m2-pro", [job("convex", 1)]);
  const one = text(draw(<WorkQueueSection view={view([mac, other])} now={NOW} machineName="jb-m2-pro" machineId="jb-m2-pro" onAll={() => {}} />));
  expect(one).toContain("Waiting on jb-m2-pro 1");
  expect(one).not.toContain("jb-m5-max");
  const all = text(draw(<WorkQueueSection view={view([mac, other])} now={NOW} onAll={() => {}} />));
  expect(all).toContain("Nothing waiting.");
  expect(all.indexOf("Waiting on jb-m5-max")).toBeGreaterThan(all.indexOf("Waiting to start"));
  expect(all).toContain("Waiting on jb-m2-pro 1");
});
