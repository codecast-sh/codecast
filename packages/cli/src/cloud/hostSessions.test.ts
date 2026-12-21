import { describe, expect, test } from "bun:test";
import { fetchHostSessions } from "./hostSessions";

describe("fetchHostSessions", () => {
  test("walks every page of cloud:hostSessionsPage and returns the rows newest first", async () => {
    const pages: Record<string, { rows: any[]; cursor: string | null; done: boolean }> = {
      start: { rows: [{ conversation_id: "a", updated_at: 1 }], cursor: "p2", done: false },
      p2: { rows: [{ conversation_id: "b", updated_at: 3 }], cursor: "p3", done: false },
      p3: { rows: [{ conversation_id: "c", updated_at: 2 }], cursor: "end", done: true },
    };
    const calls: any[] = [];
    const rows = await fetchHostSessions(async (name, args) => {
      calls.push([name, args.cursor]);
      return pages[(args.cursor as string | null) ?? "start"];
    }, "tok", "box");
    expect(rows.map((r: any) => r.conversation_id)).toEqual(["b", "c", "a"]);
    expect(calls).toEqual([["cloud:hostSessionsPage", null], ["cloud:hostSessionsPage", "p2"], ["cloud:hostSessionsPage", "p3"]]);
  });

  test("asks the one-read cloud:hostSessions when the backend has no paged query", async () => {
    const names: string[] = [];
    const rows = await fetchHostSessions(async (name) => {
      names.push(name);
      if (name === "cloud:hostSessionsPage") throw new Error("[Request ID: x] Server Error\nCould not find public function for 'cloud:hostSessionsPage'");
      return [{ conversation_id: "old" }];
    }, "tok", "box");
    expect(rows).toEqual([{ conversation_id: "old" }]);
    expect(names).toEqual(["cloud:hostSessionsPage", "cloud:hostSessions"]);
  });

  test("a failed page throws rather than answer with a partial roster", async () => {
    let n = 0;
    await expect(fetchHostSessions(async () => {
      if (n++ === 0) return { rows: [{ conversation_id: "a" }], cursor: "p2", done: false };
      throw new Error("JavaScript execution ran out of memory");
    }, "tok", "box")).rejects.toThrow("out of memory");
  });
});
