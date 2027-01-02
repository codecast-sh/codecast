import { describe, expect, test } from "bun:test";
import { deriveLiveAt } from "./inboxProjection";

describe("an open terminal dialog on a quiet session (deriveLiveAt)", () => {
  const HOUR = 3_600_000, T = 10 * HOUR;
  const row = { status: "active", updated_at: T, message_count: 3, agent_status: "working", agent_status_updated_at: T, daemon_alive_until: 20 * HOUR, dialog_count: 3, dialog_key: "mac:1", dialog_at: T };
  const asks = (over: object, t: number) => deriveLiveAt({ ...row, last_heartbeat: t, ...over } as any, t).awaiting_input;
  test("asks for as long as it stands, past the status's trust, until the next message or the process stops", () => {
    expect([T + 60_000, T + 2 * HOUR].map((t) => asks({}, t))).toEqual([true, true]);
    expect(asks({ agent_status: "stopped" }, T + 60_000)).toBe(false);
    expect(asks({ message_count: 4 }, T + 2 * HOUR)).toBe(false);
  });
});
