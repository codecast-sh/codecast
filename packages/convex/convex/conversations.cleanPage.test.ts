import { describe, expect, test } from "bun:test";
import { pageCleanRows, CLEAN_NEWEST_PAGE_BYTES, CLEAN_OLDER_PAGE_BYTES } from "./lib/messageReads";
import { agentSetupMarker } from "@codecast/shared/contracts/agentToolSetup";
import { makeFakeDb } from "./testDb";

const CONV = "conversations_1" as any;
let n = 0;
const row = (m: Record<string, unknown>) => ({ _id: `messages_${++n}`, conversation_id: CONV, timestamp: n * 10, ...m });
const work = (output: string) => {
  const id = `t${n}`;
  return [
    row({ role: "assistant", content: "", tool_calls: [{ id, name: "Bash", input: `{"command":"git log"}` }] }),
    row({ role: "user", tool_results: [{ tool_use_id: id, content: output }] }),
  ];
};
const wake = () => row({ role: "user", content: `<scheduled-task title="sweep">look</scheduled-task>` });

async function walk(messages: any[], drawable: number) {
  const db = makeFakeDb({ messages });
  const pages = [];
  let before: number | undefined;
  for (;;) {
    const page = await pageCleanRows(db, CONV, { before, drawable });
    pages.push(page);
    if (page.next_before === null) return pages;
    before = page.next_before;
  }
}

describe("pageCleanRows", () => {
  test("one page reaches past a day of machine traffic to what the person said", async () => {
    const asked = row({ role: "user", content: "what is left?" });
    const messages = [asked, row({ role: "assistant", content: "Two things." }), ...Array.from({ length: 150 }, () => [wake(), ...work("x".repeat(500))]).flat()];
    const [page, ...rest] = await walk(messages, 20);
    expect(rest).toEqual([]);
    expect(page.rows.map((r) => r.content).filter(Boolean)).toContain("what is left?");
    expect(page.rows.length).toBeLessThan(6);
    expect(page.until).toBe(messages[messages.length - 1].timestamp);
  });

  test("pages end where an exchange opens and together hold every exchange once", async () => {
    const messages = Array.from({ length: 30 }, (_, i) => [row({ role: "user", content: `q${i}` }), ...work("ok"), row({ role: "assistant", content: `a${i}` })]).flat();
    const pages = await walk(messages, 7);
    expect(pages.length).toBeGreaterThan(3);
    const all = pages.reverse().flatMap((p) => p.rows.map((r: any) => r.content));
    expect(all).toEqual(Array.from({ length: 30 }, (_, i) => [`q${i}`, `a${i}`]).flat());
    for (const p of pages) expect(p.rows[0].role).toBe("user");
  });

  test("a walk past its byte budget stops at the next exchange and says where to go on", async () => {
    const heavy = "x".repeat(CLEAN_NEWEST_PAGE_BYTES.soft / 4);
    const messages = Array.from({ length: 28 }, () => [wake(), ...work(heavy)]).flat();
    const pages = await walk(messages, 20);
    // The newest page answers after 4 of these, and each older one walks further.
    const older = Math.ceil(CLEAN_OLDER_PAGE_BYTES.soft / heavy.length);
    expect(pages.length).toBe(1 + Math.ceil((28 - 4) / older));
    expect(JSON.stringify(pages).length).toBeLessThan(5_000);
  });

  const answered = (name: string, answer: string) => [
    row({ role: "user", content: "go" }),
    row({ role: "assistant", content: "", tool_calls: [{ id: "asked", name, input: "{}" }] }),
    row({ role: "user", tool_results: [{ tool_use_id: "asked", content: answer }] }),
  ];
  const callsOn = (page: any) => page.rows.flatMap((r: any) => (r.tool_calls ?? []).map((c: any) => c.id));
  const resultsOn = (page: any) => page.rows.flatMap((r: any) => (r.tool_results ?? []).map((x: any) => x.tool_use_id)).filter(Boolean);
  // Bytes that end the newest page between the answer and its question.
  const upToTheAnswer = (name: string, answer: string) => {
    const asked = answered(name, answer);
    return [...asked, ...Array.from({ length: 80 }, () => work("x".repeat(CLEAN_NEWEST_PAGE_BYTES.hard / 80 - 1000))).flat()];
  };
  test("an answer the byte limit parts from its question is on the page that read it", async () => {
    const pages = await walk(upToTheAnswer("AskUserQuestion", "a".repeat(100_000)), 20);
    expect(pages.length).toBe(2);
    expect(resultsOn(pages[0])).toEqual(["asked"]);
    expect(callsOn(pages[1])).toEqual(["asked"]);
  });

  test("a command drawn only for its output is read on the page that has the output", async () => {
    const [page] = await walk(upToTheAnswer("Bash", "a".repeat(100_000) + agentSetupMarker("computer")), 20);
    expect(callsOn(page)).toEqual(["asked"]);
    expect(resultsOn(page)).toEqual(["asked"]);
  });

  test("a message stored twice shows once, as its first copy", async () => {
    const asked = row({ role: "user", content: "what is left?" });
    const again = { ...asked, _id: "messages_again" };
    const named = row({ role: "user", content: "and now?", message_uuid: "m1" });
    const later = row({ role: "user", content: "and now?", message_uuid: "m1" });
    const [page] = await walk([asked, again, named, later, wake()], 20);
    expect(page.rows.map((r: any) => r._id).slice(0, 2)).toEqual([asked._id, named._id]);
    expect(page.rows.filter((r: any) => !r.content?.startsWith("<"))).toHaveLength(2);
    expect(page.drawable).toBe(2);
  });

  test("rows sharing the cursor's timestamp are not lost between pages", async () => {
    const messages = [row({ role: "user", content: "first" }), row({ role: "user", content: "twin a" }), row({ role: "user", content: "twin b" }), row({ role: "user", content: "last" })];
    messages[1].timestamp = messages[2].timestamp = 5000; messages[3].timestamp = 6000; messages[0].timestamp = 4000;
    const pages = await walk(messages, 2);
    expect(pages.flatMap((p) => p.rows.map((r: any) => r.content)).sort()).toEqual(["first", "last", "twin a", "twin b"]);
  });
});
