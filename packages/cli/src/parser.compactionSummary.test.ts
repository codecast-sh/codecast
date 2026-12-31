import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { entryTimeBefore } from "./compactionCoverage.js";
import { extractMessages, type ClaudeSessionEntry } from "./parser.js";

describe("a compaction summary written ahead of its compaction", () => {
  const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.";
  const at = (s: string) => `2026-12-24T${s}Z`;
  const line = (o: Record<string, unknown>) => ({ sessionId: "s", ...o }) as unknown as ClaudeSessionEntry;
  const summary = (stamp: string) => line({ type: "user", uuid: "sum", isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: at(stamp), message: { role: "user", content: SUMMARY } });
  const boundary = line({ type: "system", subtype: "compact_boundary", uuid: "b", content: "Conversation compacted", timestamp: at("09:10:52.403") });
  const before = line({ type: "assistant", uuid: "a1", timestamp: at("08:30:00.000"), message: { role: "assistant", content: [{ type: "text", text: "working" }] } });
  const after = line({ type: "assistant", uuid: "a2", timestamp: at("09:10:59.380"), message: { role: "assistant", content: [{ type: "text", text: "back" }] } });

  test("is filed at its compaction and says what it covers", () => {
    const out = extractMessages([before, boundary, summary("08:06:24.030"), after]);
    expect(out.map((m) => m.uuid)).toEqual(["a1", "b", "sum", "a2"]);
    expect(out.map((m) => m.timestamp)).toEqual([...out.map((m) => m.timestamp)].sort((a, b) => a - b));
    expect(out[2].timestamp).toBe(Date.parse(at("09:10:52.403")));
    expect(out[2].coversUntil).toBe(Date.parse(at("08:06:24.030")));
  });

  test("a sync pass that starts after the boundary row still files it there", () => {
    const attachment = line({ type: "attachment", uuid: "at", attachment: { type: "date" }, timestamp: at("09:10:52.399") });
    const [row] = extractMessages([attachment, summary("08:06:24.030")]);
    expect(row.timestamp).toBe(Date.parse(at("09:10:52.399")));
  });

  test("a summary stamped after its boundary keeps its own time", () => {
    const [, row] = extractMessages([boundary, summary("09:10:52.900")]);
    expect(row.timestamp).toBe(Date.parse(at("09:10:52.900")));
    expect(row.coversUntil).toBeUndefined();
  });

  test("a sync pass that starts at the summary files it at the boundary the pass before read", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "early-summary-"));
    const file = path.join(dir, "s.jsonl");
    const attachment = line({ type: "attachment", uuid: "at", attachment: { type: "date" }, timestamp: at("09:10:52.399") });
    const untimed = line({ type: "file-history-snapshot" });
    for (const between of [[], [attachment], [untimed, attachment, untimed]]) {
      const read = [before, boundary, ...between].map((e) => JSON.stringify(e) + "\n").join("");
      fs.writeFileSync(file, read + JSON.stringify(summary("08:06:24.030")) + "\n");
      const preceding = await entryTimeBefore(file, Buffer.byteLength(read));
      const [row] = extractMessages([summary("08:06:24.030")], undefined, preceding);
      expect([row.timestamp, row.coversUntil]).toEqual([Date.parse(at("09:10:52.403")), Date.parse(at("08:06:24.030"))]);
    }
    expect(await entryTimeBefore(file, 0)).toBe(0);
    fs.rmSync(dir, { recursive: true });
  });
});
