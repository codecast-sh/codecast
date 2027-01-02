import { describe, expect, test } from "bun:test";
import { redactionValuesOf } from "@codecast/shared/contracts/secrets";
import { buildMatcher, redactWithMatcher } from "./knownValueMatcher.js";

const fromFile = (content: string) => buildMatcher(redactionValuesOf("file", { content }).map((value) => ({ value, name: "zz-doc", vault: true as const })));
const MARK = "[redacted:known:zz-doc]";
const divider = "|---|---|---|---|---|";
const table = (row: string, indent = "") => [`| A | B | C | D | E |`, row, `| 1 | 2 | 3 | 4 | 5 |`].map((line) => indent + line).join("\n");

describe("a stored document with a table", () => {
  test("leaves other tables of that shape whole, and its own secret redacted", () => {
    const token = ["Zq7", "Kp2", "Lm9", "Xw4", "Rt8", "Vb3"].join("");
    const m = fromFile(`${table(divider)}\n${token}\n`);
    const text = `Before\n\n| Option | V | W | X | Y |\n${divider}\n| one | 1 | 2 | 3 | `;
    expect(redactWithMatcher(`${text}${token} |`, m)).toBe(`${text}${MARK} |`);
  });

  test("whatever the stored table looks like: indented, aligned, without outer pipes, wide, or under a password heading", () => {
    const wide = `|${"-".repeat(90)}|${"-".repeat(90)}|`;
    const cases: Array<[stored: string, shown: string]> = [
      [`- list\n${table(divider, "  ")}\n`, `| a | b | c | d | e |\n${divider}\n`],
      ["A | B | C | D | E\n---: |---|---|---|---|\n", "| a | b | c | d |\n|---|---|---|---|\n"],
      ["A | B | C | password\n|---|---|---|---|\n", "| a | b | c | d |\r\n|---|---|---|---|\r\n"],
      [`| a | b |\n${wide}\n${"some words here\n".repeat(700)}`, `| Option | V |\n${wide}\n| 1 | 2 |`],
      [`${table(divider)}\n`, `1. | a | b | c \\| x | d | e |\n   ${divider}\n`],
      [`${table(divider)}\n`, `> | a | b | c | d | e |\n> ${divider}\n`],
    ];
    for (const [stored, shown] of cases) expect(redactWithMatcher(shown, fromFile(stored))).toBe(shown);
  });

  test("in a tool's input too, which is redacted as one line of JSON", () => {
    const token = ["Zq7", "Kp2", "Lm9", "Xw4", "Rt8", "Vb3"].join("");
    const m = fromFile(`${table(divider)}\n${token}\nPASSWORD=${divider}\n`);
    const input = (secret: string) => JSON.stringify({ file: "plan.md", content: `# Plan\n\n${table(divider)}\n\n${secret}\n` });
    expect(redactWithMatcher(input(token), m)).toBe(input(MARK));
    expect(redactWithMatcher(JSON.stringify({ content: `the password is\n${divider}\n` }), m)).toBe(JSON.stringify({ content: `the password is\n${MARK}\n` }));
  });

  test("in a tool's input whose table opens or closes the JSON string", () => {
    const m = fromFile(`# Stored\n\n${table(divider)}\nPASSWORD=${divider}\n`);
    const whole = [
      { content: table(divider) },
      { old: `| A | B | C | D | E |\n${divider}`, new: `| "a" | b\\ | c | d | e |\n${divider}` },
      { path: "C:\\", content: `| A | B | C | D | E |\n${divider}` },
    ];
    for (const input of whole) expect(redactWithMatcher(JSON.stringify(input), m)).toBe(JSON.stringify(input));
    // The next string starts anew: a header in the one before is not above it.
    const apart = { a: `| A | B | C | D | E |\n${divider}`, b: divider, c: `the password is\n${divider}` };
    expect(redactWithMatcher(JSON.stringify(apart), m)).toBe(JSON.stringify({ ...apart, b: MARK, c: `the password is\n${MARK}` }));
  });
});

test("a credential assigned in a stored env file is redacted printed alone, whatever it reads like", () => {
  for (const [name, value] of [["DB_PASSWORD", "WINTER_BLUE_HORSE"], ["DB_PASSWORD", "Winter2027@example.com"], ["API_TOKEN", "BlueWinterBird"]]) {
    expect(redactWithMatcher(`it is ${value} now`, fromFile(`NAME=app\n${name}=${value}\n`))).toBe(`it is ${MARK} now`);
  }
});

describe("a password of divider characters", () => {
  const forms = [
    (v: string) => `machine a.dev\nlogin ana\npassword\n# mine\n${v}\n`,
    (v: string) => `username: ana\npassword: |-\n  ${v}\n`,
    (v: string) => `PASSWORD=${v}\n`,
    (v: string) => `first line\n${v}\nlast line\n`,
  ];

  test("stays redacted printed alone, in its own file and under a line that is no header of its width", () => {
    for (const value of ["_".repeat(16), "|---|---|---|---|", "*-_==:||**:_-:|=", "-".repeat(20), `|${"-".repeat(16)}|`, `${"-".repeat(16)}|`]) {
      for (const form of forms) {
        const m = fromFile(form(value));
        for (const text of [value, `the password is\n${value}\n`, `    the password is\n    ${value}\n`, `the \\| password is\n${value}\n`, `| a | b |\n${value}\n`, `\n${value}`]) {
          expect(redactWithMatcher(text, m)).toBe(text.replace(value, MARK));
        }
        for (const line of form(value).split("\n").filter((l) => l.includes(value))) expect(redactWithMatcher(line, m)).toContain(MARK);
      }
    }
  });

  test("a secret that starts inside a divider row and runs past it is still redacted", () => {
    const m = buildMatcher([{ value: "|---|---|", vault: true, name: "zz-doc" }, { value: "---|\nsecret-tail", vault: true, name: "zz-doc" }]);
    expect(redactWithMatcher("| a | b |\n|---|---|\nsecret-tail", m)).toBe(`| a | b |\n|---|${MARK}`);
  });

  test("a very long divider row is judged once", () => {
    const row = "---|".repeat(50_000);
    const text = `${"a|".repeat(50_000)}\n${row}`;
    const m = buildMatcher([{ value: "---|---|", vault: true, name: "zz-doc" }]);
    const from = performance.now();
    expect(redactWithMatcher(text, m) === text).toBe(true);
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});
