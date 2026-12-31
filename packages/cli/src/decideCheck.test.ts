// The readers `cast decide` starts on a card (decideCheck.ts): what each is handed, how the spawn's roster maps back
// to them, and the repository addendum every brief carries.
import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { cardToRead, readersFromRoster, readersSpawnInput, repoAddendum } from "./decideCheck";
import { READER_ANGLES, readerBrief, withAddendum, type CardToRead } from "@codecast/shared/contracts/cardReaderBrief";
import { describeRead, attachedPages, formatDecisionList, pageAccessLine, pickDecisionTarget, type DecisionRow } from "./decideCommand";

const card: CardToRead = { handle: "sd-42", version: 2, question: "Should a declined card get one retry?", report_url: "https://codecast.sh/a/abc123", task: "ct-9", asked_in: "jx7abcd" };

describe("each reader's brief", () => {
  test("names the card, its version and page, and ends with the verdict command for that version", () => {
    for (const angle of READER_ANGLES) {
      const brief = readerBrief(angle, card, null);
      expect(brief).toContain("Card sd-42, version 2");
      expect(brief).toContain("https://codecast.sh/a/abc123");
      expect(brief.trimEnd()).toEndWith("EOF");
      expect(brief).toContain("cast decide read sd-42 --version 2 --verdict pass|revise|stand_down --findings -");
    }
  });

  test("a closed page is handed at the address that opens it, with a word on keeping its key; an open one is not", () => {
    const pages = { report_url: "https://codecast.sh/a/abc123?m=u1.key", options: [{ label: "Blue", url: "https://codecast.sh/a/def456?m=u1.other" }] };
    for (const angle of READER_ANGLES) {
      const brief = readerBrief(angle, { ...card, pages }, null);
      expect(brief).toContain("Its page: https://codecast.sh/a/abc123?m=u1.key (closed to everyone outside this card's team)");
      expect(brief).toContain('The page of the answer "Blue": https://codecast.sh/a/def456?m=u1.other (closed to everyone outside this card\'s team)');
      expect(brief).toContain("never write that part into your findings");
      expect(readerBrief(angle, card, null)).not.toContain("is a key");
    }
  });

  test("on a card with an open and a closed page, each says for itself whether it is closed", () => {
    const [open, shut] = ["https://codecast.sh/a/abc123", "https://codecast.sh/a/def456?m=u1.key"];
    const [isOpen, isShut] = ["(not closed to people outside this card's team)", "(closed to everyone outside this card's team)"];
    for (const angle of READER_ANGLES) {
      const openReport = readerBrief(angle, { ...card, pages: { report_url: open, options: [{ label: "Blue", url: shut }] } }, null);
      expect(openReport).toContain(`Its page: ${open} ${isOpen}`);
      expect(openReport).toContain(`The page of the answer "Blue": ${shut} ${isShut}`);
      const shutReport = readerBrief(angle, { ...card, pages: { report_url: shut, options: [{ label: "Blue", url: open }] } }, null);
      expect(shutReport).toContain(`Its page: ${shut} ${isShut}`);
      expect(shutReport).toContain(`The page of the answer "Blue": ${open} ${isOpen}`);
      for (const brief of [openReport, shutReport]) expect(brief).not.toContain("The page is closed");
    }
  });

  test("the command says who a page just published opens for", () => {
    const url = "https://codecast.sh/a/abc123";
    expect(pageAccessLine([{ url, card_only: true }], false)).toContain("you, this card's team");
    expect(pageAccessLine([{ slug: "abc123", url, card_only: false }], true, ["abc123"])).toContain("anyone with the link (--public)");
    // A page attached by its link was not published here: nothing to say.
    expect(pageAccessLine([{ url }], false)).toBeNull();
  });

  test("a page published from its file before is spoken of as it stands once the decision is posted", () => {
    const published = [{ slug: "file01", url: "https://codecast.sh/a/file01", card_only: false }];
    const line = (result: { open_pages?: string[] }) => {
      const { open, shut } = attachedPages(result, ["file01"], published);
      expect(shut).toEqual([]);
      return pageAccessLine(published, false, open, shut)!;
    };
    // The server names no open page; its gate and expiry are not established by that absence.
    const closed = line({});
    expect(closed).toContain("/a/file01");
    expect(closed).toContain("The link alone did not open it when the decision was posted");
    expect(closed).not.toContain("open to anyone");
    expect(closed).not.toContain("it opens for you");
    expect(closed).not.toContain("--public");
    // Opened on purpose, or it could not be closed.
    const open = line({ open_pages: ["file01"] });
    expect(open).toContain("stays open to anyone with the link");
    expect(open).toContain("/a/file01");
    expect(open).not.toContain("The link alone");
    expect(open).not.toContain("\n");
  });

  test("--public reports a confirmed public file independently of an unavailable report", () => {
    const published = [
      { slug: "expired1", url: "https://codecast.sh/a/expired1", card_only: false },
      { slug: "public12", url: "https://codecast.sh/a/public12", card_only: false },
    ];
    const { open, shut } = attachedPages({ open_pages: ["public12"] }, published.map((page) => page.slug), published);
    expect([open, shut]).toEqual([["public12"], []]);
    const lines = pageAccessLine(published, true, open, shut)!.split("\n");
    expect(lines.find((line) => line.includes("anyone with the link (--public)"))).toContain(published[1].url);
    expect(lines.find((line) => line.includes("anyone with the link (--public)"))).not.toContain(published[0].url);
    expect(lines.find((line) => line.includes("The link alone did not open it"))).toContain(published[0].url);
    expect(lines.find((line) => line.includes("The link alone did not open it"))).not.toContain(published[1].url);
  });

  test("a page attached by link or slug that is open is named, with what to do for a closed one", () => {
    const published = [{ slug: "abc123" }, { slug: "file01", card_only: false }];
    const given = ["abc123", "def456", "file01", undefined];
    const { open, shut } = attachedPages({ open_pages: ["abc123", "def456", "file01", "older1"] }, given, published);
    expect(shut).toEqual([]);
    expect(open).toEqual(["abc123", "def456", "file01"]);
    const line = pageAccessLine([{ slug: "abc123" } as any], false, open)!;
    expect(line).toContain("stays open to anyone with the link");
    expect(line).toContain("/a/abc123");
    expect(line).toContain("/a/def456");
    expect(line).toContain("a file name never published before");
    expect(line).not.toContain("\n");
    // Opened on purpose, or a server that does not say: no line.
    expect(pageAccessLine([], true, open)).toBeNull();
  });

  test("--public with a closed page attached by link or slug says it stays closed and how to open it", () => {
    const { open, shut } = attachedPages({ open_pages: ["abc123"] }, ["abc123", "def456", undefined], []);
    expect([open, shut]).toEqual([["abc123"], ["def456"]]);
    const line = pageAccessLine([], true, open, shut)!;
    expect(line).toContain("still closed: https://codecast.sh/a/def456");
    expect(line).toContain("cast publish set def456 --public");
    expect(line).not.toContain("abc123");
    expect(pageAccessLine([], false, [], shut)).toBeNull();
  });

  test("the cold reader is not told where the card came from; the record reader is", () => {
    expect(readerBrief("cold", card, null)).not.toContain("ct-9");
    expect(readerBrief("cold", card, null)).not.toContain("jx7abcd");
    expect(readerBrief("record", card, null)).toContain("Its task: ct-9");
    expect(readerBrief("record", card, null)).toContain("jx7abcd");
  });

  test("the cold reader judges from the page alone; the record reader tests need and evidence", () => {
    const cold = readerBrief("cold", card, null);
    expect(cold).toContain("its page alone, without opening anything else");
    expect(cold).toContain("produced by running");
    const record = readerBrief("record", card, null);
    expect(record).toContain("does a person need to be asked");
    expect(record).toContain("wording a named person owns");
    expect(record).toContain("stand_down");
  });

  test("only the record reader, who runs the page's commands, is told to work in one private folder, keep it and name it", () => {
    expect(readerBrief("record", card, null)).toContain("Run them in a private folder");
    expect(readerBrief("record", card, null)).toContain("Leave the folder in place when you finish");
    expect(readerBrief("record", card, null)).toContain("The last line of your findings, on a pass too, gives its full path and\nmachine, and says that it shows only the last check");
    expect(readerBrief("cold", card, null)).not.toContain("private folder");
  });

  test("the record reader asks for a file's path instead of searching the disk, and leaves nothing running", () => {
    expect(readerBrief("record", card, null)).toContain("ask the asking session for the path and the machine");
    expect(readerBrief("record", card, null)).toContain("stop any command of yours\nthat is still running");
  });

  test("a run ruled out on the record is a stated gap to the cold reader, and the record reader tests the ruling", () => {
    const cold = readerBrief("cold", card, null);
    expect(cold).toContain("an after nobody ran, fails.\n   Two gaps do not fail.");
    expect(cold).toContain("someone other than the writer ruled out a\n   run");
    expect(cold).toContain("or a gap item 5 allows");
    expect(readerBrief("record", card, null)).toContain("ruled out on the record, by someone\n  other than the writer");
  });

  test("words a rule requires are noted by the cold reader and their rule is tested by the record reader", () => {
    const addendum = "The publishing step needs the second answer to be called Keep.";
    const cold = readerBrief("cold", card, addendum);
    expect(cold).toContain("## Words a rule requires");
    expect(cold).toContain("Words noted as required count against none of these.");
    expect(cold).toContain(addendum);
    const record = readerBrief("record", card, addendum);
    expect(record).toContain("words the card says a rule requires are required");
    expect(record).not.toContain("## Words a rule requires");
  });

  test("a second round hands each reader its own angle's findings and the writer's answer", () => {
    const again = { ...card, prior_checks: [
      { angle: "cold", verdict: "revise", findings: "1. The question names a test.", version: 1 },
      { angle: "record", verdict: "pass", findings: "", version: 1 },
    ], check_reply: "1. Reworded in terms of customers." };
    const cold = readerBrief("cold", again, null);
    expect(cold).toContain("1. The question names a test.");
    expect(cold).toContain("1. Reworded in terms of customers.");
    expect(readerBrief("record", again, null)).not.toContain("The question names a test.");
  });

  test("a form's every field reaches both readers as the person sees it: label, choices, that it starts empty and is required", () => {
    const form = { fields: [
      { key: "k_scope", label: "Which orders?", type: "select" as const, options: ["All late orders", "Only the first"] },
      { key: "k_cap", label: "Most to refund", type: "number" as const },
      { key: "k_note", label: "Words for the customer", type: "text" as const },
      { key: "k_tell", label: "Email them?", type: "bool" as const },
    ] };
    const shown = { decision: { short_id: "sd-42", question: "How are late orders refunded?", kind: "form", form, read: { version: 1, passed: 0, of: 2, started: 0, verdicts: [] } } };
    const lines = [
      `1. "Which orders?": a menu of "All late orders", "Only the first"; required, starts empty`,
      `2. "Most to refund": a number; required, starts empty`,
      `3. "Words for the customer": a line of text; required, starts empty`,
      `4. "Email them?": yes or no; required, starts empty`,
    ];
    for (const angle of READER_ANGLES) {
      const brief = readerBrief(angle, cardToRead(shown, "sd-42"), null);
      expect(brief).toContain(`it can be sent only once every field has an answer:\n${lines.join("\n")}`);
      expect(brief).not.toContain("k_scope");
    }
    const listed = formatDecisionList([{ id: "x", options: [], blocking: true, status: "checking", created_at: 0, ...shown.decision } as any]);
    for (const line of lines) expect(listed).toContain(line);
    // A card edited from a form to a choice keeps the old form on its row; nobody sees it.
    expect(readerBrief("cold", cardToRead({ decision: { ...shown.decision, kind: "single" } }, "sd-42"), null)).not.toContain("Which orders?");
  });

  test("a card with no page says so as a finding", () => {
    expect(readerBrief("cold", { ...card, report_url: undefined }, null)).toContain("It has no page");
  });

  test("the spawn input is one brief per reader, split on the line spawn splits on, with none inside a brief", () => {
    const input = readersSpawnInput(card, "Owners:\n---\nSamvit owns policy wording.");
    expect(input.split(/\r?\n---\r?\n/)).toHaveLength(READER_ANGLES.length);
  });
});

describe("the readers' sessions", () => {
  test("map to the readers by the order the briefs went in", () => {
    const out = `warning\n${JSON.stringify({ parent: "jx7abcd", sessions: [{ short_id: "jx1", conversation_id: "c1" }, { short_id: "jx2", conversation_id: "c2" }] })}`;
    expect(readersFromRoster(out)).toEqual([{ angle: "cold", session: "jx1" }, { angle: "record", session: "jx2" }]);
  });
  test("a roster short of a reader is an error, never a half-read card", () => {
    expect(() => readersFromRoster(JSON.stringify({ sessions: [{ short_id: "jx1" }] }))).toThrow("expected 2");
  });
});

describe("the repository addendum", () => {
  test("is read from .codecast/presenter.md at the checkout's root and follows the brief", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "addendum-"));
    execFileSync("git", ["init", "-q", dir]);
    expect(repoAddendum(dir)).toBeNull();
    fs.mkdirSync(path.join(dir, ".codecast"));
    fs.writeFileSync(path.join(dir, ".codecast", "presenter.md"), "Policy wording goes to Samvit.\n");
    fs.mkdirSync(path.join(dir, "sub"));
    expect(repoAddendum(path.join(dir, "sub"))).toBe("Policy wording goes to Samvit.");
    expect(withAddendum("# Base", repoAddendum(dir))).toBe("# Base\n\n# This team's addendum (.codecast/presenter.md)\n\nPolicy wording goes to Samvit.");
    expect(withAddendum("# Base\n", null)).toBe("# Base");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("is main's copy when the checkout is older than main", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "addendum-"));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
    const [main, old] = [path.join(dir, "main"), path.join(dir, "old")];
    const write = (text: string) => { fs.writeFileSync(path.join(main, ".codecast", "presenter.md"), text); git(main, "add", "."); git(main, "commit", "-qm", text); };
    fs.mkdirSync(path.join(main, ".codecast"), { recursive: true });
    git(main, "init", "-qb", "main");
    write("Old rule.");
    git(dir, "clone", "-q", main, old);
    write("New rule.");
    git(old, "fetch", "-q");
    expect(fs.readFileSync(path.join(old, ".codecast", "presenter.md"), "utf-8")).toBe("Old rule.");
    expect(repoAddendum(old)).toBe("New rule.");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("how the CLI shows a read card", () => {
  const row = (extra: Partial<DecisionRow>): DecisionRow => ({ id: "x", short_id: "sd-42", question: "Retry?", options: [{ label: "Yes" }], blocking: true, status: "checking", created_at: Date.now(), ...extra });
  test("a card with its readers says nobody is asked yet, its page and where the read stands", () => {
    const text = formatDecisionList([row({ report_url: "https://codecast.sh/a/abc123", read: { version: 2, passed: 1, of: 2, started: 2, verdicts: [{ angle: "cold", verdict: "pass" }] } })]);
    expect(text).toContain("with its readers, nobody asked yet (read: 1 of 2 passed (version 2; cold pass))");
    expect(text).toContain("page: https://codecast.sh/a/abc123");
  });
  test("a read that never started says so", () => {
    expect(describeRead(row({ read: { version: 1, passed: 0, of: 2, started: 0, verdicts: [] } }))).toBe("read: 0 of 2 passed (version 1; no readers started)");
  });
  test("edit and cancel with no id find a card still with its readers", () => {
    expect(pickDecisionTarget([row({})])).toEqual({ id: "sd-42" });
  });
});

test("only the record reader gets the recipients, even when an older server cannot supply them", () => {
  for (const recipients of ["Ana (Founder), Ben", undefined]) {
    const shown = cardToRead({ decision: { question: card.question, recipients } }, card.handle);
    expect(readerBrief("record", shown, null)).toContain(`It goes to: ${recipients ?? "could not be read"}\n`);
    expect(readerBrief("cold", shown, null)).not.toContain("It goes to:");
  }
});
