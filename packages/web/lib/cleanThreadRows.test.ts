// The clean thread drawn from reduced rows (cleanRowReducer, what the server
// sends) must be the one drawn from the raw transcript.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { cleanKeepsSystemRow, cleanRowReducer, opensExchange } from "@codecast/shared/contracts/cleanThreadRows";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { buildCleanThread } from "./cleanThread";
import { classifyUserRows } from "./userRowKinds";
import { FOLD_KEPT_USER_KINDS } from "../components/conversation/classify";
import { joinCleanTail } from "./cleanThreadCache";
import type { Message, TimelineItem } from "../components/conversation/types";

/** Every row a clean thread draws, in order, with what it says. */
function drawn(messages: Message[]) {
  const timeline = messages.map((data) => ({ type: "message", data }) as TimelineItem);
  const kinds = classifyUserRows(timeline, messages, { hasMoreAbove: true });
  const results = new Map(messages.flatMap((m) => (m.tool_results ?? []).map((r) => [r.tool_use_id, r] as const)));
  const { rows } = buildCleanThread({ timeline, userKindOf: (id) => kinds.get(id)?.kind, resultOf: (id) => results.get(id) });
  return messages.flatMap((m) => {
    if (m.role === "user") return FOLD_KEPT_USER_KINDS.has(kinds.get(m._id)!.kind) ? [{ id: m._id, content: m.content }] : [];
    if (m.role === "system") return cleanKeepsSystemRow(m.content, m.subtype) ? [{ id: m._id, content: m.content }] : [];
    const row = rows.get(m._id);
    return row ? [{ id: m._id, ...row, results: row.tools.map((t) => results.get(t.id)?.content) }] : [];
  });
}

function reduce(messages: Message[]): Message[] {
  const r = cleanRowReducer<any>();
  for (const m of [...messages].reverse()) r.push(m);
  return r.rows();
}

/** Reduced in pages that end where the server would end them, then joined. */
function reduceInPages(messages: Message[], every: number): Message[] {
  const pages: Message[][] = [];
  let r = cleanRowReducer<any>();
  for (const m of [...messages].reverse()) {
    r.push(m);
    if (r.atBoundary && r.drawable >= every) { pages.unshift(r.rows()); r = cleanRowReducer<any>(); }
  }
  return [r.rows(), ...pages].flat();
}

let n = 0;
const msg = (m: Partial<Message> & { role: string }): Message => ({ _id: `m${++n}`, timestamp: n * 1000, ...m }) as Message;
const calls = (command: string, output = "ok"): Message[] => {
  const id = `t${n + 1}`;
  return [
    msg({ role: "assistant", content: "", thinking: "hm", tool_calls: [{ id, name: "Bash", input: JSON.stringify({ command }) }] }),
    msg({ role: "user", tool_results: [{ tool_use_id: id, content: output }] }),
  ];
};
const TURNS: Array<() => Message[]> = [
  () => [msg({ role: "user", content: "how is it going?" })],
  () => [msg({ role: "user", content: formatSessionMessage("jx7abcd", "done with ct-1") })],
  () => [msg({ role: "user", content: `<scheduled-task title="sweep">look around</scheduled-task>` })],
  () => [msg({ role: "user", content: "<task-notification>build finished</task-notification>" })],
  () => [msg({ role: "user", content: "<task-notification>build finished</task-notification>\nand what did it say?" })],
  () => [msg({ role: "user", content: "[Request interrupted by user]" })],
  () => [msg({ role: "user", content: "<command-name>/effort</command-name><command-args>high</command-args>" })],
  () => [msg({ role: "user", content: "This session is being continued from a previous conversation that ran out of context. Summary: x" })],
  () => [msg({ role: "assistant", content: "Working through it." })],
  () => [msg({ role: "assistant", content: "No response requested." })],
  () => [msg({ role: "assistant", content: "<system-reminder>only a tag</system-reminder>" })],
  () => calls("git status", "x".repeat(4000)),
  () => calls("rg 'cast say' packages"),
  () => calls(`cast say "Two things landed."`),
  () => calls(`cd ~/src && cast say - <<'EOF'\nLonger words.\nEOF`),
  () => calls(`cd /tmp\ncast say hello`),
  () => calls(`cd ~/src && FOO=1 timeout 90 cast vault request --field key\necho done`),
  () => calls(`git status\n\tcast text me "Landed."`),
  () => calls(`echo hi\ncast decide "Which?" -o "A :: a" -o "B :: b"`, "sd-13"),
  () => calls(`bash -lc 'cast say "From inside."'`),
  () => calls(`cast decide ls\ngit log --grep "cast say hi"`),
  () => calls(`cast decide "Ship it?" -o "Yes :: a" -o "No :: b"`, "sd-12"),
  () => { const id = `t${n + 1}`; return [msg({ role: "assistant", content: "Which?", tool_calls: [{ id, name: "AskUserQuestion", input: "{}" }] }), msg({ role: "user", tool_results: [{ tool_use_id: id, content: "the first" }] })]; },
  () => [msg({ role: "system", subtype: "compact_boundary", content: "compacted" })],
  () => [msg({ role: "system", content: "You've hit your limit" })],
];

describe("cleanRowReducer", () => {
  test("a clean thread over reduced rows is the clean thread over the raw transcript", () => {
    let seed = 7;
    const rand = (max: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % max; };
    for (let run = 0; run < 400; run++) {
      const raw = Array.from({ length: 5 + rand(40) }, () => TURNS[rand(TURNS.length)]()).flat();
      const want = drawn(raw);
      expect(drawn(reduce(raw))).toEqual(want);
      expect(drawn(reduceInPages(raw, 1 + rand(4)))).toEqual(want);
      // The live tail laid over it from its first opener on, as the view joins them.
      const seam = raw.findIndex((m, i) => i > raw.length / 2 && opensExchange(m));
      if (seam > 0) {
        const older = reduce(raw).filter((m) => m.timestamp < raw[seam].timestamp);
        expect(drawn([...older, ...raw.slice(seam)])).toEqual(want);
      }
    }
  });

  test("a held page and a live tail join to the raw thread, wherever each one starts and stops", () => {
    let seed = 11;
    const rand = (max: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % max; };
    for (let run = 0; run < 1500; run++) {
      // Rows often share a timestamp. A page never splits such a group; the tail can.
      let t = 1;
      const raw = Array.from({ length: 4 + rand(20) }, () => TURNS[rand(TURNS.length)]()).flat().map((m) => ({ ...m, timestamp: (t += rand(3) ? 1 : 0) }));
      let until = 1 + rand(raw.length);
      while (until < raw.length && raw[until].timestamp === raw[until - 1].timestamp) until++;
      const tailFrom = rand(until);
      const tailTo = tailFrom + 1 + rand(raw.length - tailFrom);
      const held = { _id: "c", rows: reduce(raw.slice(0, until)), before: null, until: raw[until - 1].timestamp, _cachedAt: 1 };
      expect(drawn(joinCleanTail(held, raw.slice(tailFrom, tailTo), raw[tailFrom].timestamp))).toEqual(drawn(raw.slice(0, Math.max(until, tailTo))));
    }
  });

  test("a tail that starts on the reply keeps the question that shares its timestamp", () => {
    const question = { ...msg({ role: "user", content: "well?" }), timestamp: 5 };
    const reply = { ...msg({ role: "assistant", content: "Yes." }), timestamp: 5 };
    const held = { _id: "c", rows: reduce([question, reply]), before: null, until: 5, _cachedAt: 1 };
    expect(joinCleanTail(held, [reply], 5).map((m) => m._id)).toEqual([question._id, reply._id]);
    expect(drawn(joinCleanTail(held, [reply], 5))).toEqual(drawn([question, reply]));
  });

  test("pages that part a call from its result still show the answer", () => {
    const id = "ask";
    const raw = [...TURNS[0](), msg({ role: "assistant", content: "Which?", tool_calls: [{ id, name: "AskUserQuestion", input: "{}" }] }), ...TURNS[0](), msg({ role: "user", tool_results: [{ tool_use_id: id, content: "the first" }] }), ...calls("git status")];
    for (let cut = 1; cut < raw.length; cut++) {
      expect(drawn([...reduce(raw.slice(0, cut)), ...reduce(raw.slice(cut))])).toEqual(drawn(raw));
    }
  });

  test("a command is told by what it runs, on whichever line, as the view tells it", () => {
    for (const command of ["cast say hello", 'cast decide "Which?" -o "A :: a"', "cast vault request --field key", "cast secrets request --field key", 'cast text me "Landed."']) {
      for (const line of [command, `cd /tmp\n${command}`, `cd /tmp\r\n${command}`, `ls;\t${command}`]) {
        const raw = calls(line);
        expect(drawn(raw).length).toBe(1);
        expect(drawn(reduce(raw))).toEqual(drawn(raw));
      }
    }
    expect(reduce(calls(`git commit -m "cast say hi"`)).filter((m) => m.tool_calls)).toEqual([]);
  });

  test("a message long after a command or an unanswered question is still the person's", () => {
    const ask = msg({ role: "assistant", content: "Which?", tool_calls: [{ id: "unanswered", name: "AskUserQuestion", input: "{}" }] });
    for (const before of [TURNS[6](), [ask]]) {
      const raw = [...before, ...calls("git status"), ...TURNS[0]()];
      expect(drawn(reduce(raw))).toEqual(drawn(raw));
    }
  });

  test("rows that land after the walk join the newest exchange, not an older one of the person's", () => {
    const raw = [...TURNS[0](), msg({ role: "assistant", content: "Going well." }), ...TURNS[2](), ...calls("git status")];
    const later = msg({ role: "assistant", content: "Nothing to report." });
    expect(drawn([...reduce(raw), later])).toEqual(drawn([...raw, later]));
  });

  test("a day of machine traffic leaves almost nothing", () => {
    const raw = [...TURNS[0](), msg({ role: "assistant", content: "On it." }), ...Array.from({ length: 200 }, () => [...TURNS[1](), ...calls("git log", "y".repeat(2000)), msg({ role: "assistant", content: "Noted." })]).flat()];
    const reduced = reduce(raw);
    expect(reduced.length).toBeLessThan(5);
    expect(JSON.stringify(reduced)).not.toContain("yyyy");
  });

  // A private dump of a real transcript, when one is at hand.
  const dump = process.env.CLEAN_ROWS_DUMP;
  test.skipIf(!dump)("a real transcript", () => {
    const raw = JSON.parse(readFileSync(dump!, "utf8")) as Message[];
    const reduced = reduce(raw);
    expect(drawn(reduced)).toEqual(drawn(raw));
    for (const every of [1, 3, 10]) expect(drawn(reduceInPages(raw, every))).toEqual(drawn(raw));
    console.log({ raw: raw.length, rawBytes: JSON.stringify(raw).length, reduced: reduced.length, bytes: JSON.stringify(reduced).length, drawn: drawn(raw).length });
  });
});
