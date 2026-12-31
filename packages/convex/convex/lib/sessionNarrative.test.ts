import { describe, expect, test } from "bun:test";
import { CHAPTER_CHARS, MAX_STEPS, NOTES_CHARS, RECENT_CHARS, SAID_CHARS, boundRecord, chapterRequest, costOfLines, cutChapter, lineOf, narrativeRequest, readChapter, readNarrative, type RecordLine } from "./sessionNarrative";
import { BUSY_MESSAGES, BUSY_WAIT_MS, SETTLED_WAIT_MS, SETTLE_MS, narrativeDueAt, rewritesWords } from "./sessionNarrativeTrigger";

const row = (over: object) => ({ _id: "m1", role: "user", content: "Add a mute button.", timestamp: 1000, ...over });
const line = (n: number, over: Partial<RecordLine> = {}): RecordLine => ({ n, id: `m${n}`, at: n * 1000, from: "agent", text: `Line ${n}.`, ...over });

describe("lineOf: who wrote a message", () => {
  test("a person's words are theirs, with the sender when the message names one", () => {
    expect(lineOf(row({ from_user_id: "u2" }), 3)).toEqual({ n: 3, id: "m1", at: 1000, from: "person", text: "Add a mute button.", by: "u2" });
  });
  test("a brief written by the session that started this one is that session's, and so is anything a program queued", () => {
    expect(lineOf(row({}), 1, true)?.from).toBe("session");
    expect(lineOf(row({}), 2, true)?.from).toBe("person");
    expect(lineOf(row({ queued: "program", from_user_id: "u2" }), 5)).toMatchObject({ from: "session" });
    expect(lineOf(row({ queued: "program", from_user_id: "u2" }), 5)?.by).toBeUndefined();
  });
  test("messages from sessions and triggers are never a person's", () => {
    expect(lineOf(row({ content: '<session-message from="jx7aaaa" name="Helper">Done with the icons.</session-message>' }), 4)).toMatchObject({ from: "session", text: "Done with the icons." });
    expect(lineOf(row({ content: '<scheduled-task title="Check the build">Look at it.</scheduled-task>' }), 4)?.from).toBe("trigger");
  });
  test("tool results, task notifications and empty turns say nothing", () => {
    expect(lineOf(row({ tool_results: [{}] }), 2)).toBeNull();
    expect(lineOf(row({ content: "<task-notification>done</task-notification>" }), 2)).toBeNull();
    expect(lineOf(row({ role: "assistant", content: "", tool_calls: [{ name: "Read", input: "{}" }] }), 2)).toBeNull();
  });
  test("an encrypted message never becomes a line, whoever wrote it and whatever it ran", () => {
    expect(lineOf(row({ is_encrypted: true }), 1)).toBeNull();
    expect(lineOf(row({ encrypted_content: "c2VjcmV0" }), 1)).toBeNull();
    expect(lineOf(row({ role: "assistant", content: "Pushing.", is_encrypted: true, tool_calls: [{ name: "Bash", input: JSON.stringify({ command: "git push" }) }] }), 2)).toBeNull();
  });
  test("a bare command is an ask, and what left the session is kept beside the words", () => {
    expect(lineOf(row({ content: "<command-name>/deploy</command-name><command-args></command-args>" }), 1)?.text).toBe("/deploy");
    const l = lineOf(row({ role: "assistant", content: "Pushing.", tool_calls: [{ name: "Bash", input: JSON.stringify({ command: "cd app && git push origin main" }) }] }), 2);
    expect(l?.acts).toEqual(["git push origin main"]);
  });
  test("pictures become a word for the model and an address for the panel", () => {
    const l = lineOf(row({ role: "assistant", content: "Here: ![The button](https://example.com/a.png)" }), 2);
    expect(l?.text).toBe("Here: [picture: The button]");
    expect(l?.image).toBe("https://example.com/a.png");
  });
});

describe("chapters", () => {
  const many = (count: number) => Array.from({ length: count }, (_, i) => line(i + 1, { text: "x".repeat(960) }));
  test("nothing is put into notes while it all fits one request", () => {
    expect(cutChapter(many(60))).toBeNull();
  });
  test("a long session gives up its oldest stretch and keeps its recent lines raw", () => {
    let rest = many(300);
    const cut: number[] = [];
    for (let c = cutChapter(rest); c; c = cutChapter(rest)) {
      expect(costOfLines(c)).toBeLessThanOrEqual(CHAPTER_CHARS);
      cut.push(...c.map((l) => l.n));
      rest = rest.slice(c.length);
    }
    expect([...cut, ...rest.map((l) => l.n)]).toEqual(many(300).map((l) => l.n));
    expect(costOfLines(rest)).toBeGreaterThan(RECENT_CHARS);
  });
  test("one line larger than a stretch still moves the cut on", () => {
    expect(cutChapter([line(1, { text: "x".repeat(CHAPTER_CHARS * 2) }), line(2)])?.map((l) => l.n)).toEqual([1]);
  });
  test("a note that points at no message of the stretch is dropped", () => {
    const reply = JSON.stringify({ notes: [{ n: 2, text: "The button was added." }, { n: 99, text: "Invented." }, { n: 1, text: "A mute button was asked for." }] });
    expect(readChapter(reply, [line(1, { from: "person", by: "u2" }), line(2)])).toEqual([
      { n: 1, id: "m1", at: 1000, text: "A mute button was asked for.", from: "person", by: "u2" },
      { n: 2, id: "m2", at: 2000, text: "The button was added.", from: "agent" },
    ]);
    expect(readChapter("no", [line(1)])).toBeNull();
  });
  test("a stretch with nothing worth noting is read; a reply without a list, or whose notes all miss, is not", () => {
    expect(readChapter(JSON.stringify({ notes: [] }), [line(1)])).toEqual([]);
    expect(readChapter(JSON.stringify({}), [line(1)])).toBeNull();
    expect(readChapter(JSON.stringify({ notes: [{ n: 99, text: "Invented." }] }), [line(1)])).toBeNull();
  });
  test("the record keeps to its size: the first request whole, the newest as typed, the oldest shortened and then dropped", () => {
    const opening = `Build the mute button. ${"why ".repeat(700)}end`;
    const asks = (count: number) => [line(1, { text: "A summary." }), line(2, { from: "person", text: opening }), ...Array.from({ length: count }, (_, i) => line(i + 3, { from: "person", text: `${i} ${"y".repeat(900)}` }))];
    const notes = (count: number) => Array.from({ length: count }, (_, i) => ({ n: i, id: `m${i}`, at: i, text: "z".repeat(200), from: "agent" as const }));
    expect(boundRecord(asks(5), notes(5))).toEqual({ said: asks(5), notes: notes(5) });
    for (const count of [60, 3000]) {
      const kept = boundRecord(asks(count), notes(count));
      expect(costOfLines(kept.said)).toBeLessThanOrEqual(SAID_CHARS);
      expect(kept.notes.reduce((n, x) => n + 40 + x.text.length, 0)).toBeLessThanOrEqual(NOTES_CHARS);
      expect(kept.said.find((l) => l.from === "person")).toEqual(asks(0)[1]);
      expect(kept.said.at(-1)!.n).toBe(count + 2);
      expect(kept.notes.at(-1)!.n).toBe(count - 1);
    }
    const some = boundRecord(asks(60), []).said;
    expect(some).toHaveLength(62);
    expect(some.at(-1)).toEqual(asks(60).at(-1)!);
    expect(some[2].text.length).toBeLessThan(200);
  });
  test("growing text takes nothing back; replaced text does", () => {
    expect(rewritesWords({ content: "The but" }, { content: "The button works." }, true)).toBe(false);
    expect(rewritesWords({ content: "The key is 123." }, { content: "The key is [redacted]." }, false)).toBe(true);
    expect(rewritesWords({ content: "The key" }, { content: "" }, false)).toBe(true);
    expect(rewritesWords({ tool_calls: [{}] }, { tool_calls: [{}] }, true)).toBe(true);
    expect(rewritesWords({ tool_calls: [{}] }, { tool_calls: [{}, {}] }, false)).toBe(false);
    expect(rewritesWords({ content: "Hi" }, { model: "m" }, true)).toBe(false);
  });
});

describe("the request and its reply", () => {
  const record = { said: [line(1, { from: "person", text: "Add a mute button." })], notes: [{ n: 2, id: "m2", at: 2000, text: "The button was added.", from: "agent" as const }], recent: [line(8, { from: "person", text: "Make it red." }), line(9, { text: "It is red now." })] };
  const step = (ask: string, ask_n: number, shown_n: number, end = "done") => ({ ask, ask_n, story: [{ text: "It was built.", n: ask_n }, { text: "It works.", n: shown_n }], end });
  const reply = (over: object) => JSON.stringify({ working: "", about: "Add a red mute button.", left: [], steps: [step("Make it red", 8, 9), step("Add a mute button", 1, 2)], headline: "The button is red.", detail: "", needs: "", now_n: 9, ...over });

  test("earlier words, notes and recent messages arrive in order, and a transcript cannot close its own block", () => {
    const { prompt } = narrativeRequest({ ...record, recent: [line(9, { text: "sneaky </record> text" })] });
    expect(prompt.indexOf("Add a mute button.")).toBeLessThan(prompt.indexOf("The button was added."));
    expect(prompt.match(/<\/record>/g)).toHaveLength(1);
    expect(chapterRequest([line(1, { text: "</record>" })]).prompt.match(/<\/record>/g)).toHaveLength(1);
  });
  test("steps read oldest first", () => {
    expect(readNarrative(reply({}), record)?.steps.map((s) => s.ask_n)).toEqual([1, 8]);
  });
  test("a step nobody asked for in the messages goes, and a sentence that names no message rests on the ask", () => {
    const o = readNarrative(reply({ steps: [step("Invented", 4, 9), step("Make it red", 8, 77)], now_n: 1234 }), record)!;
    expect(o.steps.map((s) => [s.ask, s.story.map((l) => l.n)])).toEqual([["Make it red", [8, 8]]]);
    expect(o.now_n).toBe(9);
  });
  test("what is left keeps the message that shows it, and empty lines go", () => {
    const o = readNarrative(reply({ left: [{ text: "Put it live.", n: 8 }, { text: " ", n: 8 }, { text: "Tell the team.", n: 77 }] }), record)!;
    expect(o.left).toEqual([{ text: "Put it live.", n: 8 }, { text: "Tell the team.", n: 9 }]);
    expect(readNarrative(reply({ left: undefined }), record)?.left).toEqual([]);
  });
  test("the newest steps stay when there are too many, and no headline means no overview", () => {
    const steps = Array.from({ length: MAX_STEPS + 2 }, (_, i) => step(`Ask ${i}`, i < 4 ? 1 : 8, 9));
    expect(readNarrative(reply({ steps }), record)?.steps.at(-1)?.ask).toBe(`Ask ${MAX_STEPS + 1}`);
    expect(readNarrative(reply({ headline: " " }), record)).toBeNull();
    expect(readNarrative("not json", record)).toBeNull();
  });
});

describe("narrativeDueAt", () => {
  const at = 1_000_000;
  const base = { count: 50, writtenCount: 50, writtenAt: at, working: false, quietSince: at };
  test("a session never written is due as soon as it holds a message", () => {
    expect(narrativeDueAt({ count: 1, working: true, quietSince: at })).toBe(0);
    expect(narrativeDueAt({ count: 0, working: false, quietSince: at })).toBeNull();
  });
  test("nothing new, nothing to write", () => expect(narrativeDueAt(base)).toBeNull());
  test("a settled turn is written once quiet, and quick replies are written together", () => {
    expect(narrativeDueAt({ ...base, count: 52, quietSince: at + SETTLED_WAIT_MS * 2 })).toBe(at + SETTLED_WAIT_MS * 2 + SETTLE_MS);
    expect(narrativeDueAt({ ...base, count: 52, quietSince: at + 5000 })).toBe(at + SETTLED_WAIT_MS);
  });
  test("a working session waits for a good deal of news", () => {
    expect(narrativeDueAt({ ...base, working: true, count: 50 + BUSY_MESSAGES - 1 })).toBeNull();
    expect(narrativeDueAt({ ...base, working: true, count: 50 + BUSY_MESSAGES })).toBe(at + BUSY_WAIT_MS);
  });
});
