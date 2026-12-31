/**
 * The pure seams of the engine wrapper: our vocabulary → the engine's, and
 * the flow-level auto-shot placement. Everything here runs without a browser.
 */

import { describe, expect, test } from "bun:test";
import { carryLogins, castVoice, isUnattachableTab, lastMutatingIndex, mayLoadAPage, normalizeTabArgs, parseShotArgs, parseViewportSize, translate, readEvalScript, loginRaisePlan, LOGIN_RAISE_COOLDOWN_MS } from "./cliEngine.js";
import { parseEngineRefs, rankByVisibility, withOrdinals } from "./engineRefs.js";

describe("carryLogins on the cloud host", () => {
  // The host's clone of its own ~/.config/google-chrome carries a
  // sourceProfile, so the state guards alone would run the carry and fail
  // late on the missing Keychain. The remote guard has to come first.
  test("returns before reading state or provisioning on a remote device", async () => {
    let read = 0;
    let provisioned = 0;
    await carryLogins("github.com", {
      isRemote: () => true,
      readState: () => { read++; return { port: 1, sourceProfile: "Default", channel: "chrome" } as any; },
      provision: async () => { provisioned++; return { injected: 0, host: "github.com" }; },
    });
    expect(read).toBe(0);
    expect(provisioned).toBe(0);
  });
  test("on a laptop the same state carries", async () => {
    const calls: any[] = [];
    await carryLogins("github.com", {
      isRemote: () => false,
      readState: () => ({ port: 1, sourceProfile: "Default", channel: "chrome" } as any),
      provision: async (...a) => { calls.push(a); return { injected: 0, host: "github.com" }; },
    });
    expect(calls).toEqual([[1, "https://github.com", { profileDir: "Default", channel: "chrome" }]]);
  });
});

describe("translate: tab", () => {
  test("tab switch becomes the engine's bare tab <ref>, which it reads as a switch", () => {
    // The engine has no `switch` operation and would read it as a tab label.
    expect(translate("tab", ["switch", "t3"], null)).toEqual([{ args: ["tab", "t3"] }]);
    expect(translate("tab", ["close", "t3"], null)).toEqual([{ args: ["tab", "close", "t3"] }]);
  });
});

describe("translate: text", () => {
  test("bare text reads the whole page", () => {
    expect(translate("text", [], null)).toEqual([{ args: ["read"] }]);
  });

  test("a selector positional reads one element via get text", () => {
    expect(translate("text", ["div[role=main]"], null)).toEqual([{ args: ["get", "text", "div[role=main]"] }]);
  });

  test("a ref positional reads one element, in engine spelling", () => {
    expect(translate("text", ["#e42"], null)).toEqual([{ args: ["get", "text", "@e42"] }]);
  });

  test("-s / --selector spell the same thing", () => {
    expect(translate("text", ["-s", "div.a3s"], null)).toEqual([{ args: ["get", "text", "div.a3s"] }]);
    expect(translate("text", ["--selector", "div.a3s"], null)).toEqual([{ args: ["get", "text", "div.a3s"] }]);
  });

  test("a leading flag still means the whole-page read", () => {
    expect(translate("text", ["--outline"], null)).toEqual([{ args: ["read", "--outline"] }]);
  });

  test("a URL positional reads the document, not an element", () => {
    expect(translate("text", ["https://example.com/guide"], null)).toEqual([
      { args: ["read", "https://example.com/guide"] },
    ]);
  });
});

describe("translate: read passes through", () => {
  test("read is its own verb, flags intact", () => {
    expect(translate("read", ["--outline"], null)).toEqual([{ args: ["read", "--outline"] }]);
  });

  test("read -s <sel> is absorbed as scoped element text", () => {
    expect(translate("read", ["-s", "[role=main]"], null)).toEqual([{ args: ["get", "text", "[role=main]"] }]);
    expect(translate("read", ["--selector", "div.a3s", "--json"], null)).toEqual([
      { args: ["get", "text", "div.a3s", "--json"] },
    ]);
  });

  test("read with a URL keeps -s out of the way (engine reports it)", () => {
    expect(translate("read", ["https://x.com", "-s", "div"], null)).toEqual([
      { args: ["read", "https://x.com", "-s", "div"] },
    ]);
  });

  test("diff is reachable for snapshot deltas", () => {
    expect(translate("diff", ["snapshot"], null)).toEqual([{ args: ["diff", "snapshot"] }]);
  });
});

describe("parseEngineRefs", () => {
  // The one rule that was actually got wrong: a ref is not always the first
  // thing in its bracket. Elements with state render as
  // `[expanded=false, ref=e162]`, and a filter looking for the literal
  // "[ref=" hid every such element from `find` — on a live GitHub page that
  // was 35 of 254 elements, including the Watch and Code buttons.
  const stdout = [
    "- generic",
    '  - link "All issues" [ref=e9]',
    '  - button "Watch: Participating in anthropics/claude-code." [expanded=false, ref=e162]',
    "  - listitem [level=1]",
    '    - link "anthropics" [ref=e47]',
    '  - checkbox "Remember me" [checked, ref=e77]',
    '  - StaticText "Watch"',
  ].join("\n");

  test("keeps refs whose bracket starts with flags, not just bare [ref=", () => {
    expect(parseEngineRefs(stdout).map((i) => i.name)).toEqual([
      "All issues",
      "Watch: Participating in anthropics/claude-code.",
      "anthropics",
      "Remember me",
    ]);
  });

  test("parses role and keeps the printable line", () => {
    const watch = parseEngineRefs(stdout)[1];
    expect(watch.role).toBe("button");
    expect(watch.line).toBe(
      '- button "Watch: Participating in anthropics/claude-code." [expanded=false, ref=e162]',
    );
  });

  test("lines without a ref never become items", () => {
    const roles = parseEngineRefs(stdout).map((i) => i.role);
    expect(roles).not.toContain("listitem");
    expect(roles).not.toContain("StaticText");
  });

  test("carries the ref itself, and no ordinal when every name is its own", () => {
    expect(parseEngineRefs(stdout).map((i) => i.ref)).toEqual(["e9", "e162", "e47", "e77"]);
    expect(parseEngineRefs(stdout).every((i) => i.nth === undefined)).toBe(true);
  });
});

describe("ordinals on the engine's snapshot", () => {
  // Verbatim from agent-browser 0.34.0 on a three-row list: three identical
  // lines, nothing to tell the rows apart (ct-49555).
  const dupes = [
    '- heading "Duplicate names" [level=1, ref=e1]',
    '- button "Delete" [ref=e3]',
    '- button "Delete" [ref=e4]',
    '- button "Delete" [ref=e5]',
    '- button "Rerender" [ref=e2]',
  ].join("\n");

  test("numbers the namesakes in the order the page shows them", () => {
    expect(parseEngineRefs(dupes).map((i) => [i.ref, i.nth])).toEqual([
      ["e1", undefined],
      ["e3", 1],
      ["e4", 2],
      ["e5", 3],
      ["e2", undefined],
    ]);
  });

  test("prints the ordinal on the repeats and leaves everything else alone", () => {
    expect(withOrdinals(dupes).split("\n")).toEqual([
      '- heading "Duplicate names" [level=1, ref=e1]',
      '- button "Delete" [ref=e3]',
      '- button "Delete (2nd)" [ref=e4]',
      '- button "Delete (3rd)" [ref=e5]',
      '- button "Rerender" [ref=e2]',
    ]);
  });

  test("a page with nothing ambiguous on it is passed through untouched", () => {
    const plain = ['- link "All issues" [ref=e9]', '- button "Watch" [expanded=false, ref=e162]'].join("\n");
    expect(withOrdinals(plain)).toBe(plain);
  });

  test("same name under different roles is not a duplicate", () => {
    const mixed = ['- link "Delete" [ref=e3]', '- button "Delete" [ref=e4]'].join("\n");
    expect(withOrdinals(mixed)).toBe(mixed);
  });
});

describe("translate: -s selector quoting", () => {
  test("unquoted attribute values are quoted for snapshot scoping", () => {
    expect(translate("snapshot", ["-i", "-s", "div[role=main]"], null)).toEqual([
      { args: ["snapshot", "-i", "-s", 'div[role="main"]'] },
    ]);
  });

  test("already-quoted and attribute-free selectors pass unchanged", () => {
    expect(translate("snapshot", ["-s", 'div[role="main"]'], null)).toEqual([
      { args: ["snapshot", "-s", 'div[role="main"]'] },
    ]);
    expect(translate("diff", ["snapshot", "--selector", "#main .list"], null)).toEqual([
      { args: ["diff", "snapshot", "--selector", "#main .list"] },
    ]);
  });
});

describe("lastMutatingIndex", () => {
  test("names the last page-changing step, not the first", () => {
    expect(lastMutatingIndex(["open example.com", "snapshot -i", "click #e2", "get text div.a3s"])).toBe(2);
  });

  test("a flow with no page-changing step has none", () => {
    expect(lastMutatingIndex(["snapshot -i", "get text div.a3s"])).toBe(-1);
  });

  test("type only counts when it submits", () => {
    expect(lastMutatingIndex(["open x.com", 'type #e1 "hi"'])).toBe(0);
    expect(lastMutatingIndex(["open x.com", 'type #e1 "hi" --submit'])).toBe(1);
  });
});

describe("readEvalScript", () => {
  test("positional args join into one script", () => {
    expect(readEvalScript(["document.title"], null)).toBe("document.title");
  });

  test("--file reads the script from disk", () => {
    const p = `${process.env.TMPDIR ?? "/tmp"}/eval-test-${process.pid}.js`;
    require("node:fs").writeFileSync(p, "1 + 1");
    expect(readEvalScript(["--file", p], null)).toBe("1 + 1");
    require("node:fs").rmSync(p);
  });

  test("-b decodes base64", () => {
    expect(readEvalScript(["-b", Buffer.from("2+2").toString("base64")], null)).toBe("2+2");
  });

  test("--stdin uses the body when available and refuses inside a flow", () => {
    expect(readEvalScript(["--stdin"], "a\nb")).toBe("a\nb");
    expect(() => readEvalScript(["--stdin"], null)).toThrow(/not available/);
  });

  test("no script at all is an error", () => {
    expect(() => readEvalScript([], null)).toThrow(/no script/);
  });
});

describe("rankByVisibility", () => {
  const boxes: Record<string, { width: number; height: number } | null> = {
    a: { width: 0, height: 0 },
    b: { width: 120, height: 24 },
    c: null, // box unknown — treated as visible, never demoted on a guess
  };
  test("zero-size elements sink below visible ones, order otherwise kept", () => {
    const { ordered, hidden } = rankByVisibility(["a", "b", "c"], (h) => boxes[h]);
    expect(ordered).toEqual(["b", "c", "a"]);
    expect([...hidden]).toEqual(["a"]);
  });

  test("all visible: untouched", () => {
    expect(rankByVisibility(["b", "c"], (h) => boxes[h]).ordered).toEqual(["b", "c"]);
  });
});

describe("loginRaisePlan", () => {
  const now = 1_000_000_000;
  test("an already-authed page never raises, even with no prior raise on record", () => {
    expect(loginRaisePlan(null, undefined, now)).toBe("signed-in");
    expect(loginRaisePlan(null, now - LOGIN_RAISE_COOLDOWN_MS * 10, now)).toBe("signed-in");
  });

  test("a pending sign-in raises when no raise happened recently", () => {
    expect(loginRaisePlan("accounts.google.com", undefined, now)).toBe("raise");
    expect(loginRaisePlan("accounts.google.com", now - LOGIN_RAISE_COOLDOWN_MS - 1, now)).toBe("raise");
  });

  test("a pending sign-in inside the cooldown does not raise again", () => {
    expect(loginRaisePlan("accounts.google.com", now - 10_000, now)).toBe("cooldown");
    expect(loginRaisePlan("accounts.google.com", now - LOGIN_RAISE_COOLDOWN_MS + 1, now)).toBe("cooldown");
  });
});

describe("tab ls and engine wording", () => {
  test("`tab ls` lists and `tab rm` closes, instead of reading as a tab label", () => {
    expect(normalizeTabArgs(["ls"])).toEqual(["list"]);
    expect(normalizeTabArgs(["rm", "t2"])).toEqual(["close", "t2"]);
    expect(translate("tab", ["ls"], null)).toEqual([{ args: ["tab", "list"] }]);
    expect(normalizeTabArgs(["docs"])).toEqual(["docs"]);
  });

  test("engine messages name cast browser, never the engine binary", () => {
    expect(castVoice("No tab with label `ls`; run `agent-browser tab`")).toBe("No tab with label `ls`; run `cast browser tab`");
  });

  test("Chrome refusing the debugger is recognised", () => {
    expect(isUnattachableTab("✗ CDP error (Target.attachToTarget): Cannot attach to this target.")).toBe(true);
    expect(isUnattachableTab("tab_gone")).toBe(false);
  });
});

describe("parseShotArgs", () => {
  const opts = (args: string[]) => {
    const r = parseShotArgs(args);
    if ("error" in r) throw new Error(r.error);
    return r.opts;
  };

  test("the spellings agents reach for: -o, --out, --path, --full-page", () => {
    expect(opts(["-o", "/tmp/a.png"]).out).toBe("/tmp/a.png");
    expect(opts(["--out=/tmp/a.png"]).out).toBe("/tmp/a.png");
    expect(opts(["--path", "a.png", "--full-page"])).toEqual({ out: "a.png", full: true });
    expect(opts(["t1-1440.png", "-s", "#hero"])).toEqual({ out: "t1-1440.png", selector: "#hero" });
  });

  test("a flag shot does not have is refused, never handed to the engine as a selector", () => {
    const r = parseShotArgs(["--viewport-only", "/tmp/a.png"]);
    expect("error" in r && r.error).toBe("shot has no --viewport-only flag");
  });

  test("two paths are refused", () => {
    expect("error" in parseShotArgs(["a.png", "--out", "b.png"])).toBe(true);
    expect("error" in parseShotArgs(["a.png", "b.png"])).toBe(true);
  });
});

describe("parseViewportSize", () => {
  test("presets, WxH in its common spellings, and a bare width", () => {
    expect(parseViewportSize("mobile")).toEqual({ width: 390, height: 844, preset: "mobile" });
    expect(parseViewportSize("1440x900")).toEqual({ width: 1440, height: 900 });
    expect(parseViewportSize("1440*900")).toEqual({ width: 1440, height: 900 });
    expect(parseViewportSize("390")).toEqual({ width: 390, height: 844 });
    expect(parseViewportSize("1100")).toEqual({ width: 1100, height: 900 });
  });

  test("anything else is not a size", () => {
    expect(parseViewportSize("big")).toBeNull();
    expect(parseViewportSize("1440x")).toBeNull();
  });
});

describe("mayLoadAPage", () => {
  test("a click, a submit and history moves count, not only open", () => {
    for (const verb of ["open", "goto", "reload", "back", "forward"]) expect(mayLoadAPage(verb, false)).toBe(true);
    for (const verb of ["click", "type", "fill", "press", "select"]) expect(mayLoadAPage(verb, true)).toBe(true);
  });
  test("a verb that reads, or typing that did not submit, does not", () => {
    for (const verb of ["snapshot", "get", "type"]) expect(mayLoadAPage(verb, false)).toBe(false);
  });
});
