import { expect, test } from "bun:test";
import { RUN_OPTIONS, approveNeedsPresence, approvesCommandRun, approvesPersonsAct, clipRunOutput, commandLine, parseRunCommand, runResultText, MAX_RUN_OUTPUT } from "./commandRun";
import { APPROVE_FOR_SESSION } from "./secrets";
import { formatDecisionAnswer, parseDecisionAnswer } from "./decisionAnswers";

test("a pasted command line parses to the argv the machine runs, and prints back the same", () => {
  const line = `! cast role authority @ads --team Union --grant '[{"id":"a","limit":{"usd_per_month":5000}}]'`;
  const parsed = parseRunCommand(line);
  expect(parsed).toEqual({ argv: ["role", "authority", "@ads", "--team", "Union", "--grant", `[{"id":"a","limit":{"usd_per_month":5000}}]`] });
  const printed = commandLine((parsed as { argv: string[] }).argv);
  expect(printed).toBe(`cast role authority @ads --team Union --grant '[{"id":"a","limit":{"usd_per_month":5000}}]'`);
  expect(parseRunCommand(printed)).toEqual(parsed);
});

test("a value bash's printf %q quoted as $'...' reaches the command with its newlines and quotes", () => {
  // An agent passed a multi-line charter this way (jx73xst:7016); the stored charter came back as one block with literal $\n marks.
  const charter = "You are Union's agent.\n\nStart the wake.\tTab \\ back\x1b";
  const line = `cast role update @market-ma-advisor --charter $'You are Union\\'s agent.\\n\\nStart the wake.\\tTab \\\\ back\\E' --team $"Union"`;
  expect(parseRunCommand(line)).toEqual({ argv: ["role", "update", "@market-ma-advisor", "--charter", charter, "--team", "Union"] });
  expect(parseRunCommand(`cast x $'\\101\\x42\\u00e9'c`)).toEqual({ argv: ["x", "ABéc"] });
  expect(parseRunCommand(`cast x '$\\n'`)).toEqual({ argv: ["x", "$\\n"] });
});

test("$'...' byte escapes decode as UTF-8, the way bash 3.2 and the C locale print accents, curly quotes and emoji", () => {
  // printf %q of "café ’q’ 🙂" under LC_ALL=C (and bash 3.2 always).
  expect(parseRunCommand(`cast x $'caf\\303\\251 \\342\\200\\231q\\342\\200\\231 \\xf0\\x9f\\x99\\x82\\n'`)).toEqual({ argv: ["x", "café ’q’ 🙂\n"] });
  expect(parseRunCommand(`cast x $'café 🙂\\u2019'`)).toEqual({ argv: ["x", "café 🙂’"] });
  expect(parseRunCommand(`cast x $'\\ca\\UFFFFFFFF'`)).toEqual({ argv: ["x", "\x01\\UFFFFFFFF"] });
  expect(parseRunCommand(`cast x $'\\c\\\\' --y z`)).toEqual({ argv: ["x", "\x1c", "--y", "z"] });
  for (const nul of ["\\0", "\\x00", "\\u0000"]) expect(parseRunCommand(`cast x $'a${nul}b' c`)).toEqual({ argv: ["x", "a", "c"] });
});

test("anything but one cast command is refused", () => {
  for (const line of ["", "cast", "cast tasks ls | head", "cast a; cast b", "cast a && cast b", "cast a > out.txt", "cast a 2>&1", "cast decide 'q'", "cast role authority @x --grant -"]) {
    expect("error" in parseRunCommand(line)).toBe(true);
  }
});

test("given the cast verbs, a line that is not a cast command is refused at ask time", () => {
  const verbs = new Set(["role", "vault"]);
  // jx72n07:1269: `gh pr merge 5202 --squash` ran on Yes as `cast gh …` and failed.
  for (const line of ["gh pr merge 5202 --squash", "cast gh pr merge 5202", "git push"]) {
    const r = parseRunCommand(line, verbs);
    expect("error" in r && r.error).toContain("is not one");
  }
  expect(parseRunCommand("cast role ls", verbs)).toEqual({ argv: ["role", "ls"] });
});

test("only Run on a run card, or Approve on an Ask first card, is a person's act", () => {
  const run = { run: { argv: ["x"], state: "waiting" }, options: RUN_OPTIONS };
  expect(approvesCommandRun(run, 0)).toBe(true);
  expect(approvesCommandRun(run, 1)).toBe(false);
  expect(approvesPersonsAct(run, 0)).toBe(true);
  expect(approvesPersonsAct({ options: RUN_OPTIONS }, 0)).toBe(false);
  expect(approvesPersonsAct({ category: "access", options: [{ label: APPROVE_FOR_SESSION }] }, 0)).toBe(true);
  expect(approveNeedsPresence(run, 0)).toBe(false);
  expect(approveNeedsPresence({ category: "access", options: [{ label: APPROVE_FOR_SESSION }] }, 0)).toBe(false);
  expect(approveNeedsPresence({ category: "access", touch_id: true, options: [{ label: APPROVE_FOR_SESSION }] }, 0)).toBe(true);
});

test("the result rides after the answer's tag, and the answer stays the label", () => {
  const detail = runResultText({ argv: ["role", "authority", "@ads"], state: "failed", exit_code: 1, output: "Error: nope" });
  expect(detail).toContain("exit 1");
  const msg = formatDecisionAnswer({ id: "k1", question: "Grant?", answer: "Run", detail });
  expect(parseDecisionAnswer(msg)).toEqual({ id: "k1", question: "Grant?", answer: "Run", detail });
  // tmux collapsing newlines does not move the answer
  expect(parseDecisionAnswer(msg.replace(/\n/g, " "))?.answer).toBe("Run");
  expect(parseDecisionAnswer(formatDecisionAnswer({ id: "k1", question: "Q", answer: "B" }))).toEqual({ id: "k1", question: "Q", answer: "B" });
});

test("long output keeps its tail", () => {
  const out = clipRunOutput("x".repeat(MAX_RUN_OUTPUT) + "END");
  expect(out.endsWith("END")).toBe(true);
  expect(out.length).toBe(MAX_RUN_OUTPUT + 1);
});

test("an answer's permission record: from the run when the row is at hand, else from the delivered result", () => {
  const { permissionRecord, runResultText } = require("./commandRun");
  const argv = ["role", "authority", "@ads"];
  expect(permissionRecord({ question: "Q?", answer: "Approve" }, { state: "running" })).toEqual({ question: "Q?", outcome: "running" });
  expect(permissionRecord({ question: "Q?", answer: "Decline" }, { state: "skipped" })?.outcome).toBe("declined");
  expect(permissionRecord({ question: "Q?", answer: "Approve", detail: runResultText({ argv, state: "done", exit_code: 0, output: "ok" }) }, undefined)).toEqual({ question: "Q?", outcome: "done" });
  expect(permissionRecord({ question: "Q?", answer: "Approve", detail: runResultText({ argv, state: "failed", exit_code: 1, output: "no seat" }) }, undefined)).toEqual({ question: "Q?", outcome: "failed", output: "no seat" });
  expect(permissionRecord({ question: "Q?", answer: "Approve" }, undefined)).toBeNull();
  expect(permissionRecord({ question: "Q?", answer: "Decline" }, undefined)).toBeNull();
});
