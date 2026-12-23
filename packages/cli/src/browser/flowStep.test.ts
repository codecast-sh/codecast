import { describe, expect, test } from "bun:test";
import { findQuery, inlineEvalScript, joinTarget } from "./flowStep.js";
import { tokenize } from "./batch.js";

const target = (step: string) => {
  const [verb, ...rest] = tokenize(step);
  return joinTarget(verb!, rest);
};

describe("inlineEvalScript", () => {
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

  test("a script named by flag, and no script, are left to the flag reader", () => {
    for (const step of ["eval --file a.js", "eval --json -f a.js", "eval -b Mg==", "eval --stdin", "eval"]) {
      expect(inlineEvalScript(step)).toBeNull();
    }
  });
});

describe("joinTarget", () => {
  test("a selector with quoted spaces, a list and an engine suffix arrives whole", () => {
    const selector = "button[aria-label*='Switch workspace'], [aria-haspopup] >> nth=0";
    expect(target(`click ${selector}`)).toEqual([selector]);
    expect(target("hover .menu a")).toEqual([".menu a"]);
  });

  test("flags, refs and other verbs keep their arguments", () => {
    expect(target("click .menu a --new-tab")).toEqual([".menu a", "--new-tab"]);
    expect(target("click #e4 --new-tab")).toEqual(["#e4", "--new-tab"]);
    expect(target("click")).toEqual([]);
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
