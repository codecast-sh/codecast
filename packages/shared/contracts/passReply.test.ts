import { describe, expect, it } from "bun:test";
import { isInternalNote, isPassReply, isPassReplyStart, noteBeforePass, notesAmongWords, saysNothingToPerson } from "./passReply";
import { agentPassRow, passedTurns, type PassRow } from "./passTurns";

const person: PassRow = { kind: "person" };
const wake: PassRow = { kind: "wake" };
const kept: PassRow = { kind: "wake", keep: true };
const tool: PassRow = { kind: "agent", says: false, works: true };
const say: PassRow = { kind: "agent", says: true, works: false };
const card: PassRow = { kind: "agent", says: false, works: true, card: true };
const quiet: PassRow = { kind: "quiet" };
const pass: PassRow = { kind: "pass" };

/** Each turn as `rows`, starred when only the pass goes, `+` when it joins the one before. */
const turns = (...rows: PassRow[]) => passedTurns(rows).map((t) => `${t.joins ? "+" : ""}${t.whole ? t.rows.join(",") : `*${t.pass}`}`);

describe("passedTurns", () => {
  it("takes the wake, the work and the pass, and leaves the turn before", () => {
    expect(turns(person, say, wake, tool, quiet, say, pass)).toEqual(["2,3,5,6"]);
  });

  it("joins passed turns until something else comes between them", () => {
    expect(turns(wake, pass, wake, wake, pass)).toEqual(["0,1", "+2,3,4"]);
    expect(turns(wake, pass, wake, say, wake, pass)).toEqual(["0,1", "4,5"]);
    expect(turns(wake, pass, person, say, wake, pass)).toEqual(["0,1", "4,5"]);
  });

  it("keeps an answer the person was owed, whether or not the agent had begun on it", () => {
    expect(turns(person, wake, say, pass)).toEqual(["*3"]);
    expect(turns(person, tool, wake, say, pass)).toEqual(["*4"]);
    expect(turns(person, say, wake, say, pass)).toEqual(["2,3,4"]);
  });

  it("keeps a card, a report that needs a look, and a pass nothing woke", () => {
    expect(turns(wake, card, pass)).toEqual(["*2"]);
    expect(turns(kept, tool, pass)).toEqual(["*2"]);
    expect(turns(person, pass)).toEqual(["*1"]);
  });
});

describe("isPassReply", () => {
  it("reads the bare token however it is dressed, and nothing longer", () => {
    for (const text of ["[pass]", " `[pass]`\n", "**[pass]**.", "[PASS]"]) expect(isPassReply(text)).toBe(true);
    for (const text of ["", null, "pass", "Nothing new. [pass]", "[pass] The import failed."]) expect(isPassReply(text)).toBe(false);
  });

  it("holds back text that can still become a pass", () => {
    expect(["[", "[pa", "`[pass"].map(isPassReplyStart)).toEqual([true, true, true]);
    expect(["", "The", "[pr-1]"].map(isPassReplyStart)).toEqual([false, false, false]);
  });
});

describe("isInternalNote", () => {
  it("is a note only when the tags hold the whole message", () => {
    expect(isInternalNote("[internal]Checking the queue.[/internal]")).toBe(true);
    expect(isInternalNote("  [internal]\nTwo\nlines\n[/internal]\n")).toBe(true);
    for (const text of ["[internal]Checking.[/internal] It is live.", "[internal]Checking.", "[internal][/internal]", "[internal]a[/internal] b [internal]c[/internal]", "", null]) expect(isInternalNote(text)).toBe(false);
  });

  it("says nothing to the person, so an owed turn with only a note still folds with its pass", () => {
    const row = agentPassRow("[internal]Checking the queue.[/internal]", {}, () => undefined);
    expect(row).toMatchObject({ kind: "agent", says: false });
    expect(turns(person, wake, row, pass)).toEqual(["1,2,3"]);
  });
});

describe("notesAmongWords", () => {
  /** Notes in braces, words as they are. */
  const read = (text: string) => notesAmongWords(text)?.map((p) => (p.note ? `{${p.text}}` : p.text)) ?? null;

  it("sets each note apart from the words around it, in order", () => {
    expect(read("[internal]Checking.[/internal]\n\nIt is live.")).toEqual(["{Checking.}", "It is live."]);
    expect(read("It is live. [internal]Told the worker.[/internal]")).toEqual(["It is live.", "{Told the worker.}"]);
    expect(read("[internal]a[/internal]\n[internal]b\n\nc[/internal] It is live.\n\n    code\n\n[internal]d[/internal]")).toEqual(["{a}", "{b\n\nc}", "It is live.\n\n    code", "{d}"]);
    expect(read("[internal]The `[internal]` tag shows.[/internal]\n\nFixed.")).toEqual(["{The `[internal]` tag shows.}", "Fixed."]);
  });

  it("finds a note however the words before or after it end", () => {
    expect(read("It is live [internal]Told the worker.[/internal]")).toEqual(["It is live", "{Told the worker.}"]);
    expect(read("Shipped ✅ [internal]Told them.[/internal]\nTry it.")).toEqual(["Shipped ✅", "{Told them.}", "Try it."]);
    expect(read("Status: [internal]Told them.[/internal] Done.")).toEqual(["Status:", "{Told them.}", "Done."]);
    expect(read("[internal]x[/internal] codecast is live.")).toEqual(["{x}", "codecast is live."]);
    expect(read("- One\n- [internal]x[/internal]\n- [internal]y[/internal] Two\n\n> [internal]z[/internal]")).toEqual(["- One", "{x}", "{y}", "- Two", "{z}"]);
    expect(read("[internal]Ran it:\n```sh\nbun test[/internal]\n\nIt is live.")).toEqual(["{Ran it:\n```sh\nbun test}", "It is live."]);
    expect(read("[internal]Told it. [internal]b[/internal] More.[/internal]\n\nLive.")).toEqual(["{Told it. [internal]b[/internal] More.}", "Live."]);
    expect(read("[internal]a[/internal]\r\n\r\nLive.")).toEqual(["{a}", "Live."]);
  });

  it("reads a very long run of backticks at once", () => {
    const at = performance.now();
    notesAmongWords(`[internal]a[/internal]\n${"`".repeat(64_000)}x`);
    expect(performance.now() - at).toBeLessThan(500);
  });

  it("leaves alone a tag in code, named in a sentence, or without its partner", () => {
    for (const text of [
      "Wrap it: `[internal]a note[/internal]` folds.",
      "```\n[internal]a note[/internal]\n```\n\nThat is the form.",
      "```\na\n```js not its end\n[internal]x[/internal]\n```\n\nhi",
      "| a | [internal]x[/internal] |",
      "~~~md\n[internal]never closed[/internal]",
      "Put [internal]a note[/internal] around it.",
      "[internal] and [/internal] go around a note.",
      "[internal]Checking the queue.\n\nIt is live.",
      "It is live.[/internal]",
      "[internal][/internal] It is live.",
      "It is live.",
      null,
    ]) expect(read(text as string)).toBe(null);
    expect(read("[internal]Left open.\n\n[internal]Closed.[/internal]")).toEqual(["[internal]Left open.", "{Closed.}"]);
  });
});

describe("noteBeforePass", () => {
  const note = "[internal]The scan is running.\n\nIt wakes me when it ends.[/internal]";

  it("finds the note of a message that then passes, and nothing with words outside both", () => {
    for (const text of [note + "\n\n[pass]", note + "[pass]", note + "\n`[pass]`."]) expect(noteBeforePass(text)).toBe(note);
    for (const text of [note, "[pass]", note + "\n\nIt is live.\n\n[pass]", "It is live. " + note + "\n\n[pass]", note + "\n\n[pass] It is live.", "[internal]Open\n\n[pass]", "", null]) expect(noteBeforePass(text)).toBe(null);
  });

  it("passes the turn on, unless the row also works", () => {
    const row = (over = {}) => agentPassRow(note + "\n\n[pass]", over, () => undefined);
    expect(row()).toEqual({ kind: "pass" });
    expect(row({ tool_calls: [{ id: "t", name: "Bash", input: "{}" }] })).toMatchObject({ kind: "agent", says: false, works: true });
    expect(turns(wake, tool, row())).toEqual(["0,1,2"]);
  });

  it("has no words for the person", () => {
    expect([note, "[pass]", note + "\n\n[pass]", "It is live.", note + " It is live."].map(saysNothingToPerson)).toEqual([true, true, true, false, false]);
  });
});
