import { describe, expect, test } from "bun:test";
import { findQuery, joinTarget, parseEvalStep } from "./flowStep.js";
import { tokenize } from "./batch.js";

const target = (step: string) => {
  const [verb, ...rest] = tokenize(step);
  return joinTarget(verb!, rest);
};

const inlineEvalScript = (step: string) => parseEvalStep(step).script;

describe("parseEvalStep", () => {
  test("a script keeps its quotes", () => {
    const js = "document.body.innerText.slice(-900)+' || '+[...document.querySelectorAll('[role=menu]')].map(e=>e.innerText).join(' ## ')";
    expect(inlineEvalScript(`eval ${js}`)).toBe(js);
    expect(inlineEvalScript("eval 'a b' + 'c'")).toBe("'a b' + 'c'");
  });

  test("one pair of quotes around the whole script comes off", () => {
    expect(inlineEvalScript('eval "document.title"')).toBe("document.title");
    expect(inlineEvalScript(`eval "alert('hi')"`)).toBe("alert('hi')");
    expect(inlineEvalScript('eval "say(\\"hi\\")"')).toBe('say("hi")');
  });

  test("--json on either side is the step's flag, and one inside the script is the script's", () => {
    expect(inlineEvalScript("eval --json document.title")).toBe("document.title");
    expect(inlineEvalScript("eval document.title --json")).toBe("document.title");
    expect(inlineEvalScript("eval f(' --json x')")).toBe("f(' --json x')");
  });

  test("--timeout goes with its value, before or after the script", () => {
    expect(parseEvalStep('eval --timeout 5000 "document.title"')).toEqual({ script: "document.title", json: false, timeoutMs: 5000 });
    expect(parseEvalStep("eval document.title --json --timeout 5000")).toEqual({ script: "document.title", json: true, timeoutMs: 5000 });
    expect(parseEvalStep("eval --timeout 5000 --file a.js")).toEqual({ script: null, json: false, timeoutMs: 5000 });
  });

  test("a script named by flag, and no script, are left to the flag reader", () => {
    for (const step of ["eval --file a.js", "eval --json -f a.js", "eval -b Mg==", "eval --stdin", "eval"]) {
      expect(inlineEvalScript(step)).toBeNull();
    }
  });
});

describe("joinTarget", () => {
  test("a selector with quoted spaces and a list arrives whole", () => {
    const selector = "button[aria-label*='Switch workspace'], [aria-haspopup]";
    expect(target(`click ${selector}`)).toEqual([selector]);
    for (const verb of ["hover", "check", "uncheck", "scrollintoview", "highlight"]) {
      expect(target(`${verb} .menu a`)).toEqual([".menu a"]);
    }
  });

  test("flags, refs and other verbs keep their arguments", () => {
    expect(target("click .menu a --new-tab")).toEqual([".menu a", "--new-tab"]);
    expect(target("click #e4 --new-tab")).toEqual(["#e4", "--new-tab"]);
    expect(target("click")).toEqual([]);
    expect(target("drag .card .column")).toEqual([".card", ".column"]);
    expect(target("fill .name Ada Lovelace")).toEqual([".name", "Ada", "Lovelace"]);
  });
});

describe("findQuery", () => {
  test("the words are the query", () => {
    expect(findQuery(tokenize('"Sign in" now'))).toBe("Sign in now");
    expect(findQuery(["-- none --"])).toBe("-- none --");
  });

  test("a flag is refused by name, never searched for", () => {
    expect(() => findQuery(tokenize('"meet.google.com" --role link'))).toThrow(/find takes no --role/);
    expect(() => findQuery(["Save", "--role=button"])).toThrow(/find takes no --role:/);
  });
});
