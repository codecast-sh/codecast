import { describe, expect, test } from "bun:test";
import { INPUT_ACTIVE_MS, PRESENCE_FRESH_MS, isMachineActivePresence } from "./presencePolicy";

const NOW = 1_754_000_000_000;

function machineDevice(now: number, over: Record<string, unknown> = {}) {
  return {
    _id: "devices_1",
    user_id: "users_1",
    device_id: "dev-1",
    last_seen: now - 10_000,
    last_input_at: now - 30_000,
    ...over,
  };
}

describe("isMachineActivePresence", () => {
  test("live daemon + recent input = active", () => {
    expect(isMachineActivePresence([machineDevice(NOW)] as any, NOW)).toBe(true);
  });
  test("no devices = away", () => {
    expect(isMachineActivePresence([], NOW)).toBe(false);
  });
  test("input older than the window = away", () => {
    const d = machineDevice(NOW, { last_input_at: NOW - INPUT_ACTIVE_MS - 1 });
    expect(isMachineActivePresence([d] as any, NOW)).toBe(false);
  });
  // A slept Mac freezes its daemon, so last_input_at can still look recent.
  // Heartbeat staleness is what catches it.
  test("stale heartbeat = away even with recent input", () => {
    const d = machineDevice(NOW, {
      last_seen: NOW - PRESENCE_FRESH_MS - 1,
      last_input_at: NOW - 1_000,
    });
    expect(isMachineActivePresence([d] as any, NOW)).toBe(false);
  });
  // nose and the hosted agent Macs are servers, not where the human sits.
  test("remote devices never count", () => {
    const d = machineDevice(NOW, { is_remote: true });
    expect(isMachineActivePresence([d] as any, NOW)).toBe(false);
  });
  test("a device reporting no input contributes nothing", () => {
    const d = machineDevice(NOW, { last_input_at: undefined });
    expect(isMachineActivePresence([d] as any, NOW)).toBe(false);
  });
  test("one active machine is enough among idle ones", () => {
    const devices = [
      machineDevice(NOW, { _id: "d1", last_input_at: NOW - INPUT_ACTIVE_MS - 1 }),
      machineDevice(NOW, { _id: "d2", is_remote: true, last_input_at: NOW - 1_000 }),
      machineDevice(NOW, { _id: "d3", last_input_at: NOW - 1_000 }),
    ];
    expect(isMachineActivePresence(devices as any, NOW)).toBe(true);
  });
});
