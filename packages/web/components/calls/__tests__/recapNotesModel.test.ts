import { expect, test } from "bun:test";
import { formatSpanClock, formatTopicText, seqClock, talkShare } from "../recapNotesModel";

const seg = (seq: number, speaker_id: string, text: string, t0: number, t1?: number) => ({ seq, speaker_id, speaker_name: speaker_id.toUpperCase(), text, t0, t1 });

test("talk share counts words per speaker, largest first", () => {
  const rows = talkShare([seg(1, "a", "one two", 0), seg(2, "b", "one two three four five six", 10), seg(3, "a", "three four", 20), seg(4, "c", "  ", 30)]);
  expect(rows.map((r) => [r.id, r.words])).toEqual([["b", 6], ["a", 4]]);
  expect(rows[0].share).toBeCloseTo(0.6);
});

test("a line number reads as its line's clock, a gap as the line before it", () => {
  const c = seqClock([seg(3, "a", "x", 3000, 3500), seg(1, "a", "x", 0, 900), seg(5, "a", "x", 9000, 9800)]);
  expect(c.length).toBe(9800);
  expect(c.start(1)).toBe(0);
  expect(c.start(4)).toBe(3000);
  expect(c.end(4)).toBe(3500);
  expect(c.end(5)).toBe(9800);
  expect(formatSpanClock(c, 3, 5)).toBe("0:03–0:09");
  expect(formatSpanClock(c, 3, 3)).toBe("0:03");
  expect(formatSpanClock(c, undefined)).toBeNull();
});

test("formatTopicText renders heading, time range, gist and bullets cleanly", () => {
  expect(
    formatTopicText(
      {
        title: "Infra pain",
        gist: "Deploys are blocked and auth is flaky.",
        points: ["Credit card limits break jobs", "Pooled accounts get flagged"],
      },
      "1:00–3:43",
    ),
  ).toBe(
    [
      "### Infra pain (1:00–3:43)",
      "",
      "Deploys are blocked and auth is flaky.",
      "",
      "- Credit card limits break jobs",
      "- Pooled accounts get flagged",
    ].join("\n"),
  );

  expect(formatTopicText({ title: "Quick check-in", gist: "  ", points: [] })).toBe("### Quick check-in");
});
