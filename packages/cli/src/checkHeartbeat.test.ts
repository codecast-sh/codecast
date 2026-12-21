/**
 * ct-113213: a change run's Verify sat 31 and 49 min in `cast check` on a busy host, saying once what it waited for
 * and then nothing, and the runner's "printed nothing for 30m" note read as a hang that people cancelled. A wait now
 * says, every five quiet minutes, how long the check has run and what it is waiting on.
 */

import { describe, expect, test } from "bun:test";
import { HEARTBEAT_MS, quietHeartbeat, type Clock } from "./checkHeartbeat.js";

const MIN = 60_000;

function fakeClock() {
  let t = 1_000_000;
  let stopped = false;
  const clock: Clock = { now: () => t, every: () => ({ stop: () => { stopped = true; } }) };
  return { clock, advance: (ms: number) => { t += ms; }, stopped: () => stopped };
}

describe("a check that waits says so while it waits", () => {
  test("after five quiet minutes it names how long it has run and the wait it last named, then again five later", () => {
    const { clock, advance } = fakeClock();
    const lines: string[] = [];
    const beat = quietHeartbeat((l) => lines.push(l), { clock });
    beat.said("waiting for the cli typecheck pass to finish… (a first pass on a big program takes minutes)");
    advance(HEARTBEAT_MS - 1);
    beat.tick();
    expect(lines).toEqual([]);
    advance(1);
    beat.tick();
    advance(30_000);
    beat.tick();
    advance(HEARTBEAT_MS - 30_000);
    beat.tick();
    expect(lines).toEqual([
      "still checking, 5m in, nothing new for 5m: waiting for the cli typecheck pass to finish… (a first pass on a big program takes minutes)",
      "still checking, 10m in, nothing new for 5m: waiting for the cli typecheck pass to finish… (a first pass on a big program takes minutes)",
    ]);
  });

  test("anything the check says resets the quiet: a check that keeps talking adds nothing", () => {
    const { clock, advance } = fakeClock();
    const lines: string[] = [];
    const beat = quietHeartbeat((l) => lines.push(l), { clock });
    for (let i = 0; i < 6; i++) {
      advance(4 * MIN);
      beat.said(`queued: ${i} asks ahead`);
      beat.tick();
    }
    expect(lines).toEqual([]);
    advance(5 * MIN);
    beat.tick();
    expect(lines).toEqual(["still checking, 29m in, nothing new for 5m: queued: 5 asks ahead"]);
  });

  test("a long line is kept to one short line, and before anything is said it names no wait", () => {
    const { clock, advance } = fakeClock();
    const lines: string[] = [];
    const beat = quietHeartbeat((l) => lines.push(l), { clock });
    advance(HEARTBEAT_MS);
    beat.tick();
    beat.said(`checking cli on i-0abc\n${"x".repeat(500)}`);
    advance(HEARTBEAT_MS);
    beat.tick();
    expect(lines[0]).toBe("still checking, 5m in, nothing new for 5m");
    expect(lines[1]!.startsWith("still checking, 10m in, nothing new for 5m: checking cli on i-0abc x")).toBe(true);
    expect(lines[1]!.length).toBeLessThan(320);
  });

  test("its beat stays well inside the runner's 30 min silence note, and stops with the check", () => {
    expect(HEARTBEAT_MS).toBeLessThan(30 * MIN / 3);
    const { clock, stopped } = fakeClock();
    quietHeartbeat(() => {}, { clock }).stop();
    expect(stopped()).toBe(true);
  });
});
