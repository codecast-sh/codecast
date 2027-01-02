import { afterEach, expect, spyOn, test } from "bun:test";
import { readTerminalSessions } from "./endpoint";
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const endpoint = { port: 1234, token: "fixture", deviceId: "local", tmux: true };
test("cold snapshot retries a temporary 503 and restores the eventual sessions", async () => {
  let calls = 0;
  const sessions = [{ name: "cast-term-fixture", path: "/tmp", command: "sh", created: 1, attached: 0 }];
  globalThis.fetch = (async () => ++calls < 3 ? Response.json({ unavailable: true }, { status: 503 }) : Response.json({ sessions, tmux: true })) as typeof fetch;
  expect(await readTerminalSessions(endpoint, 1200)).toEqual(sessions); expect(calls).toBe(3);
});
test("expired snapshot remains unavailable instead of proving an empty session list", async () => {
  let calls = 0;
  let now = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  globalThis.fetch = (async () => { calls++; now = 100; return Response.json({ unavailable: true }, { status: 503 }); }) as typeof fetch;
  try {
    expect(await readTerminalSessions(endpoint, 100)).toBeNull(); expect(calls).toBe(1);
  } finally {
    clock.mockRestore();
  }
});
test("permanent refusal and ordinary 503 are not retried", async () => {
  for (const status of [403, 503]) {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return Response.json({ error: "refused" }, { status }); }) as typeof fetch;
    expect(await readTerminalSessions(endpoint)).toBeNull(); expect(calls).toBe(1);
  }
});
test("a machine without tmux has no listing to read, not an empty one", async () => {
  globalThis.fetch = (async () => Response.json({ sessions: [], tmux: false })) as unknown as typeof fetch;
  expect(await readTerminalSessions(endpoint)).toBeNull();
});
