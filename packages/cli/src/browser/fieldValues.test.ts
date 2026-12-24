// The field reader without a browser: which fields a page's script calls
// sensitive, and that every frame's session is read, with a frame that does
// not answer reported rather than skipped. fieldValues.chrome.test.ts drives
// the same code through real cross-origin frames.

import { describe, expect, test } from "bun:test";
import type { CdpEvent } from "./cdp.js";
import { readFieldValues, withFieldsMasked } from "./fieldValues.js";
import { SENSITIVE_FIELD_SOURCE } from "./sensitiveField.js";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { printsPage, harStops, redactHarNote, takesPicture, withoutBatchValues, withoutFieldValues, withoutListedSecrets, withoutTypedText } from "./engineReading.js";
import { stepLabel } from "../stepBatch.js";
import { NO_DATES } from "./dateParts.js";
import { hideFieldValues, HIDDEN_VALUE, NO_FIELDS, sweepFieldValues } from "./redaction.js";

const inPage = (origin: string, ancestors: string[] = []) => {
  const w: any = {};
  w.top = ancestors.length ? {} : w;
  return new Function("window", "location", `${SENSITIVE_FIELD_SOURCE}; return { sensitive, paymentFrame };`)(w, { origin, ancestorOrigins: ancestors });
};
const el = (attrs: Record<string, string>) => ({ type: attrs.type ?? "text", getAttribute: (n: string) => attrs[n] ?? null });

type Attrs = Record<string, string>;

describe("which fields are sensitive", () => {
  const { sensitive } = inPage("https://a.test");
  test("by type, autocomplete token, or whole words of the name", () => {
    for (const a of [
      { type: "password" }, { autocomplete: "cc-number" }, { autocomplete: "section-pay billing cc-csc" }, { autocomplete: "cc-exp-month" }, { autocomplete: "current-password" },
      { autocomplete: "one-time-code" }, { name: "cardnumber" }, { name: "cardNumber" }, { id: "card-number" }, { name: "exp-date" }, { id: "cardExpiry" }, { name: "card-cvc" }, { name: "cvv2" }, { name: "securityCode" }, { name: "pin" },
      { name: "password1" }, { name: "newpassword" }, { id: "userpassword" }, { name: "expiry" }, { name: "expirationDate" },
    ] as Attrs[]) expect([a, sensitive(el(a))]).toEqual([a, true]);
  });
  test("by a card number in it, whatever it is named", () => {
    expect(sensitive({ ...el({ name: "number" }), value: "4242 4242 4242 4242" })).toBe(true);
    expect(sensitive({ ...el({ name: "number" }), value: "4242 4242 4242 4241" })).toBe(false);
    expect(sensitive({ ...el({ name: "order" }), value: "100045" })).toBe(false);
  });
  test("never by a substring", () => {
    for (const a of [{ name: "email" }, { name: "passengerName" }, { id: "passport-number" }, { name: "postal-code" }, { autocomplete: "cc-name" }, { name: "account" }, { name: "discard" }, { name: "business-card" }, { name: "shipping" }] as Attrs[]) {
      expect([a, sensitive(el(a))]).toEqual([a, false]);
    }
  });
  // A component library's field: a visible label, a generated id, no name.
  const said = (label: string, how = "aria-label", type = "text") =>
    how === "label" ? { ...el({ id: ":r4:", type }), labels: [{ nodeType: 1, nodeName: "LABEL", childNodes: [{ nodeType: 3, nodeName: "#text", data: label }] }] } : el({ id: ":r4:", type, [how]: label });
  test("by its label, placeholder or title when it has no name", () => {
    for (const label of ["Expiry date", "Security code", "CVV", "One-time code", "Password", "Card number *", "Enter your 4-digit PIN", "PIN", "Pin code", "MM / YY", "MM/YYYY", "MMYY", "Expiry (MM-YY)", "Valid thru", "Verification code", "Contraseña", "Mot de passe", "Password Forgot password?"]) {
      for (const how of ["label", "aria-label", "placeholder", "title"]) expect([label, how, sensitive(said(label, how))]).toEqual([label, how, true]);
    }
  });
  test("by the element aria-labelledby names", () => {
    const root = { getElementById: (id: string) => (id === "b" ? { nodeType: 1, nodeName: "SPAN", childNodes: [{ nodeType: 3, data: "CVC" }] } : null) };
    expect(sensitive({ ...el({ "aria-labelledby": "a b" }), getRootNode: () => root })).toBe(true);
    expect(sensitive({ ...el({ "aria-labelledby": "a" }), getRootNode: () => root })).toBe(false);
  });
  test("not by a label that only mentions one", () => {
    for (const label of ["Forgot password?", "Pin this note", "Boarding pass", "Passenger name", "Passport number", "Name on card", "Postal code", "Email", "Order notes", "Company", "DD/MM/YYYY", "DD.MM.YYYY", "DD-MM-YY", "D / MM / YYYY", "dd mm yyyy", "DDMMYYYY", "MM/DD/YYYY", "YYYY-MM-DD", "Date of birth (DD/MM/YYYY)"]) expect([label, sensitive(said(label))]).toEqual([label, false]);
    expect(sensitive(said("Email or reset your password", "label"))).toBe(false);
    for (const type of ["email", "search", "textarea"]) expect(sensitive(said("Password help", "label", type))).toBe(false);
  });
  test("a payment provider's frame, and any frame inside it, but not its site as a page or a lookalike", () => {
    expect(inPage("https://js.stripe.com", ["https://shop.test"]).paymentFrame()).toBe(true);
    expect(inPage("https://assets.braintreegateway.com", ["https://shop.test"]).paymentFrame()).toBe(true);
    expect(inPage("null", ["https://js.stripe.com", "https://shop.test"]).paymentFrame()).toBe(true);
    expect(inPage("https://www.paypal.com").paymentFrame()).toBe(false);
    expect(inPage("https://js.stripe.com.evil.test", ["https://shop.test"]).paymentFrame()).toBe(false);
  });
});

/** A tab with a card form in a cross-origin frame (session "card") and another nested in that (session "deep"). */
function tab(answer: (session: string, expression: string) => unknown) {
  const ran: string[] = [];
  const handlers: Array<(ev: CdpEvent) => void> = [];
  const attach = (parent: string, sessionId: string) =>
    handlers.forEach((h) => h({ method: "Target.attachedToTarget", sessionId: parent, params: { sessionId, targetInfo: { targetId: `F-${sessionId}`, type: "iframe", url: `https://${sessionId}.test/` } } } as CdpEvent));
  const conn: any = {
    on: (h: (ev: CdpEvent) => void) => handlers.push(h),
    send: async (method: string, params: any, session: string) => {
      if (method === "Target.setAutoAttach") {
        if (session === "top") attach("top", "card");
        if (session === "card") attach("card", "deep");
        return {};
      }
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: session === "top" ? "main" : `F-${session}`, url: "" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.evaluate") {
        ran.push(session);
        return { result: { value: answer(session, params.expression) } };
      }
      return {};
    },
  };
  return { tab: { conn, sessionId: "top" }, ran };
}
const held = (secret: string[], open: string[] = []) => ({ secret, choices: [], framed: [], open, dates: NO_DATES, present: secret.length > 0 });

describe("readFieldValues", () => {
  test("reads the top page, a cross-origin frame and one nested in it", async () => {
    const t = tab((s) => (s === "top" ? held([], ["ada@a.test"]) : s === "card" ? held(["4242 4242 4242 4242"]) : held(["737"])));
    const f = await readFieldValues(t.tab);
    expect(f).toEqual({ secret: ["4242 4242 4242 4242", "737"], choices: [], framed: [], open: ["ada@a.test"], dates: NO_DATES, present: true, unread: false });
  });

  test("a frame that does not answer leaves the page unread, so its values are hidden", async () => {
    const t = tab((s) => {
      if (s === "deep") throw new Error("gone");
      return held([], ["ada@a.test"]);
    });
    const f = await readFieldValues(t.tab);
    expect(f.unread).toBe(true);
    expect(hideFieldValues('- textbox "Note" [ref=e1]: from the frame', f)).toBe(`- textbox "Note" [ref=e1]: ${HIDDEN_VALUE}`);
    expect(await readFieldValues({ conn: { send: async () => { throw new Error("closed"); }, on: () => {} } as any, sessionId: "x" })).toMatchObject({ unread: true });
  });

  test("a picture is told when a frame was not masked, and every frame is unmasked after it", async () => {
    const ok = tab(() => 1);
    expect(await withFieldsMasked(ok.tab, async (masked) => masked)).toBe(true);
    expect(ok.ran).toEqual(["top", "card", "deep", "top", "card", "deep"]);
    const bad = tab((s) => { if (s === "card") throw new Error("no"); return 1; });
    expect(await withFieldsMasked(bad.tab, async (masked) => masked)).toBe(false);
  });
});

describe("other output that repeats a value", () => {
  const f = { ...NO_FIELDS, secret: ["737"], open: ["Paris"], present: true };
  test("get value says a sensitive field is filled; an ordinary or empty one prints as it is", () => {
    expect(withoutFieldValues(["get", "value", "@e9"], "737\n", f)).toBe(`${HIDDEN_VALUE}\n`);
    expect(withoutFieldValues(["get", "value", "@e1"], "Paris\n", f)).toBe("Paris\n");
    expect(withoutFieldValues(["get", "value", "@e1"], "\n", f)).toBe("\n");
    expect(withoutFieldValues(["wait", "--fn", "x.value"], '"737"\n', f)).toBe(`"${HIDDEN_VALUE}"\n`);
    expect(JSON.parse(withoutFieldValues(["get", "value", "@e9", "--json"], '{"data":{"value":"737"}}', f)).data.value).toBe(HIDDEN_VALUE);
  });
  test("type --json does not repeat the text, and a flow's step line leaves it out", () => {
    expect(JSON.parse(withoutTypedText('{"success":true,"data":{"typed":"737"}}'))).toEqual({ success: true, data: { typed: HIDDEN_VALUE } });
    expect(stepLabel('fill #e7 "4242 4242 4242 4242" --submit')).toBe("fill #e7 [text] --submit");
    expect(stepLabel("type 4242 4242 4242 4242")).toBe("type [text]");
    expect(stepLabel("fill input[name=cvc] 737")).toBe("fill input[name=cvc] [text]");
    expect(stepLabel('type "737"')).toBe("type [text]");
    expect(stepLabel("fill #e7 --vault acme/password")).toBe("fill #e7 --vault acme/password");
    expect(stepLabel('find "Card number"')).toBe('find "Card number"');
  });
});

test("raw batch hides values in every answer, and keeps the others", () => {
  const f = { ...NO_FIELDS, secret: ["Tr0ub&4dor9", "737"], open: ["Paris"], present: true };
  expect(withoutBatchValues("Checkout\n\nTr0ub&4dor9\n\n737\n\nParis\n", f)).toBe(`Checkout\n\n${HIDDEN_VALUE}\n\n${HIDDEN_VALUE}\n\nParis\n`);
  expect(withoutBatchValues('- textbox "CVC" [ref=e4]: 737\n- textbox "City" [ref=e5]: Paris\n', f)).toBe(`- textbox "CVC" [ref=e4]: ${HIDDEN_VALUE}\n- textbox "City" [ref=e5]: Paris\n`);
  const json = JSON.parse(withoutBatchValues(JSON.stringify([{ result: { value: "737" } }, { result: { title: "Room 9" } }]), f));
  expect(json).toEqual([{ result: { value: HIDDEN_VALUE } }, { result: { title: "Room 9" } }]);
});

test("a raw command that may picture the page is masked, wherever its options put the verb", () => {
  for (const a of [["screenshot", "a.png"], ["pdf", "a.pdf"], ["--screenshot-dir", "d", "screenshot"], ["--json", "pdf", "a.pdf"], ["batch", "pdf a.pdf"], ["batch"]]) expect([a, takesPicture(a)]).toEqual([a, true]);
  for (const a of [["get", "value", "#screenshot"], ["profiler", "start"]]) expect([a, takesPicture(a)]).toEqual([a, false]);
});

test("a diff of two pages hides what the first held, though it is no longer open", () => {
  const page = '- textbox "Card number" [ref=e1]: 4242 4242 4242 4242\n- textbox "Security code" [ref=e2]: 737\n- textbox "City" [ref=e3]: Paris\n- heading "Pay" [ref=e4]';
  const now = { ...NO_FIELDS, open: ["Paris"] };
  const stdout = JSON.stringify({ data: { diff: page, snapshot1: page, snapshot2: page } });
  for (const out of [withoutFieldValues(["diff", "url", "a", "b", "--json"], stdout, now), withoutBatchValues(stdout, now)]) {
    expect(out).not.toMatch(/4242|737/);
    for (const k of ["diff", "snapshot1", "snapshot2"]) expect(JSON.parse(out).data[k]).toContain('"City" [ref=e3]: Paris\n- heading "Pay"');
  }
});

test("select --json does not repeat the option it chose", () => {
  expect(JSON.parse(withoutTypedText('{"success":true,"data":{"selected":["11"]}}'))).toEqual({ success: true, data: { selected: [HIDDEN_VALUE] } });
});

test("an address in an answer loses its card and password fields, though the form is gone", () => {
  const at = "http://a.test/got?cardNumber=4242424242424242&cvv=7391&password=Tr0ub4dor9&q=paris";
  for (const said of [at, JSON.stringify({ at })]) {
    const out = sweepFieldValues(said, NO_FIELDS);
    expect(out).not.toMatch(/4242|7391|Tr0ub/);
    expect(out).toContain("q=paris");
  }
});

test("every verb is swept but the ones known to print no page text", () => {
  for (const a of [["cookies"], ["cookies", "get", "--json"], ["tab", "list"], ["open", "https://a.test"], ["reload"], ["vitals"], ["a-verb-of-next-year"], ["storage"], ["wait", "--fn", "x"], ["network", "requests"], ["network", "--json", "requests"], ["network", "--json", "request", "r1"], ["network", "--filter", "har", "requests"], ["network", "--session", "s", "request", "r1"], ["network", "a-word-of-next-year"]]) expect([a, printsPage(a)]).toEqual([a, true]);
  for (const a of [["click", "#e1"], ["press", "Enter"], ["wait", "500"], ["network", "har", "stop"], ["network", "--json", "har", "stop"], ["network", "route", "x"]]) expect([a, printsPage(a)]).toEqual([a, false]);
  const f = { ...NO_FIELDS, secret: ["Tr0ub&4dor9", "4242 4242 4242 4242"], present: true };
  expect(withoutFieldValues(["cookies"], "remember=Tr0ub%264dor9\ncc=4242424242424242\nsid=abc\n", f)).toBe(`remember=${HIDDEN_VALUE}\ncc=${HIDDEN_VALUE}\nsid=${HIDDEN_VALUE}\n`);
  expect(withoutFieldValues(["tab", "list"], "[t1] Pay 4242 4242 4242 4242 - https://a.test/\n", NO_FIELDS)).toBe(`[t1] Pay ${HIDDEN_VALUE} - https://a.test/\n`);
});

test("cookies print their names and never a value, however they are asked for", () => {
  const H = HIDDEN_VALUE;
  const plain = "sid=made-up-1\ntheme=dark\nnone=\n", told = `sid=${H}\ntheme=${H}\nnone=[empty]\n`;
  const cookie = { name: "sid", value: "made-up-1", domain: "a.test", httpOnly: true, expires: 1 };
  const json = JSON.stringify({ success: true, data: { cookies: [cookie] } }), want = { success: true, data: { cookies: [{ ...cookie, value: H }] } };
  for (const args of [["cookies"], ["cookies", "get"]]) {
    expect(withoutFieldValues(args, plain, NO_FIELDS)).toBe(told);
    expect(JSON.parse(withoutFieldValues([...args, "--json"], json, NO_FIELDS))).toEqual(want);
  }
  expect(withoutBatchValues(withoutListedSecrets(["batch", "cookies", "get title"], `${plain}\n\nShop\n`), NO_FIELDS)).toBe(`${told}\n\nShop\n`);
  expect(withoutListedSecrets(["batch"], plain)).toBe(told); // its steps came from stdin
  expect(JSON.parse(withoutListedSecrets(["--json", "cookies"], json))).toEqual(want);
  expect(withoutListedSecrets(["batch", "eval x"], "a=1\n")).toBe("a=1\n");
  // Chrome takes almost any name, and none at all.
  for (const name of ["app:sess", "u[tok]", "a;b", 'q"q', "it's", "<x>", "two words", "https://a.test/k", ""]) {
    for (const value of ["made-up-3", "made=up=3"]) {
      expect(withoutFieldValues(["cookies"], `${name}=${value}\n`, NO_FIELDS)).toBe(`${name}=${H}\n`);
      expect(withoutListedSecrets(["batch", "cookies", "get title"], `${name}=${value}\n\nShop\n`)).toBe(`${name}=${H}\n\nShop\n`);
    }
  }
  const others = '- link "a=1" [ref=e1]\n\n{"q":"a=1"}\n\nSee https://a.test/list?page=2&x=1 for more\n\n<a class="b" href="/x?y=1">Go</a>\n';
  expect(withoutListedSecrets(["batch", "cookies", "snapshot"], others)).toBe(others);
  // Requests beside cookies keep their address, type and status, and lose only the token.
  const log = "[1.2] GET https://a.test/list?page=2 (Fetch) 200\n[1.3] GET https://a.test/api?token=made-up-4&page=3 (Fetch) 401\n";
  for (const steps of [["cookies", "get title", "network requests"], ["network requests", "cookies"]]) {
    expect(withoutBatchValues(withoutListedSecrets(["batch", ...steps], `${plain}\n${log}`), NO_FIELDS)).toBe(`${told}\n${log.replace("made-up-4", "[REDACTED_1]")}`);
  }
  const request = JSON.stringify([{ result: { headers: { authorization: "Bearer made-up-2" }, status: 200 } }]);
  expect(withoutListedSecrets(["batch", "--json"], request)).not.toContain("made-up-2");
});

test("a HAR is redacted however its recording was stopped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-har-"));
  try {
    const har = JSON.stringify({ log: { entries: [{ request: { url: "https://a.test/?token=made-up-5", headers: [{ name: "Authorization", value: "Bearer made-up-6" }] } }] } });
    const file = path.join(dir, "x.har"), odd = path.join(dir, "two words.txt");
    const calls: Array<[string[], string, string]> = [
      [["network", "har", "stop", file], "✓ Done\n", file], [["--json", "network", "har", "stop"], JSON.stringify({ data: { path: file } }), file], [["network", "har", "stop"], `HAR saved to ${file} (3 requests)\n`, file],
      ...[["network", "--json", "har", "stop", file], ["network", "har", "--json", "stop", file], ["network", "har", "stop", "--json", file], ["--session", "network", "network", "--session", "s", "har", "stop", "--session", "s", file]].map((a): [string[], string, string] => [a, "✓ Done\n", file]),
      [["network", "har", "stop", odd], "✓ Done\n", odd], [["batch", `network har stop '${odd}'`], "✓ Done\n", odd], [["batch", "network har stop"], `HAR saved to ${odd} (1 requests)\n`, odd], [["batch", `network har stop ${file}`, "get title"], "✓ Done\n\nShop\n", file], [["batch", JSON.stringify(["network", "har", "stop", file])], "✓ Done\n", file],
    ];
    for (const [args, stdout, at] of calls) {
      fs.writeFileSync(at, har);
      expect(harStops(args)).toHaveLength(1);
      expect(redactHarNote(args, stdout)).toContain(`redacted 2 secret values`);
      expect(fs.readFileSync(at, "utf-8")).not.toContain("made-up");
    }
    // Two recordings, one of them unreadable: each is told apart.
    fs.writeFileSync(file, har);
    fs.writeFileSync(odd, "not a HAR");
    const both = redactHarNote(["batch", `network har stop ${file}`, `network har stop "${odd}"`], "✓ Done\n");
    expect(both).toContain("redacted 2 secret values");
    expect(both).toContain(`could not redact the HAR ${odd}`);
    expect(redactHarNote(["batch", `network har stop ${file}`, "network har stop"], "✓ Done\n")).toContain("a HAR whose file was not found");
    expect(redactHarNote(["network", "har", "stop", path.join(dir, "none.har")], "✓ Done\n")).toContain("treat it as holding secrets");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const args of [["network", "har", "start"], ["network", "requests"], ["get", "title"], ["fill", "#q", "how to network har stop"], ["fill", "#q", "network", "har", "stop"], ["--json", "fill", "#q", "network", "har", "stop"],
    ["open", "http://a.test/network/har/stop"], ["upload", "#f", "/x/har/stop.har"], ["batch", "fill #q 'network har stop'", "get title"]]) expect([args, harStops(args)]).toEqual([args, []]);
});

describe("a hidden dropdown's choice", () => {
  const names = ["October", "November", "December"];
  const f = { ...NO_FIELDS, secret: ["Tr0ub&4dor9"], choices: [{ names: ["exp_month"], chosen: ["November", "11"], options: names, values: ["10", "11", "12"] }], present: true };
  test("page text that lists the options stays whole, and so does a sentence", () => {
    for (const verb of [["read"], ["get", "text", "body"], ["eval"]]) {
      for (const text of ["Month OctoberNovemberDecember Pay", "October\nNovember\nDecember\n", '["October","November","December"]', "Offer ends in November.", '{"note":"Offer ends in November."}']) expect(withoutFieldValues(verb, text, f)).toBe(text);
    }
  });
  test("an answer that is the choice says only that there is one", () => {
    for (const said of ["November", "11\n", '"November"', '"11"']) expect(withoutFieldValues(["eval"], said, f).trim()).toBe(HIDDEN_VALUE);
    expect(withoutFieldValues(["get", "value", "select"], "11\n", f).trim()).toBe(HIDDEN_VALUE);
    expect(JSON.parse(withoutFieldValues(["eval"], '{"month":"11","at":"November","n":3}', f))).toEqual({ month: HIDDEN_VALUE, at: HIDDEN_VALUE, n: 3 });
    expect(withoutBatchValues("Checkout\n\n11\n\nParis\n", f)).toBe(`Checkout\n\n${HIDDEN_VALUE}\n\nParis\n`);
  });
  test("the choice is hidden beside a list of the options, and the list stays whole", () => {
    const values = ["10", "11", "12"];
    const records = names.map((text, i) => ({ text, value: values[i] }));
    for (const options of [names, values, records]) {
      const field = { name: "exp_month", value: "11", options };
      expect(JSON.parse(withoutFieldValues(["eval"], JSON.stringify([field, { name: "city", value: "Paris" }], null, 2), f))).toEqual([{ ...field, value: HIDDEN_VALUE }, { name: "city", value: "Paris" }]);
      expect(JSON.parse(withoutBatchValues(JSON.stringify([{ result: field }]), f))).toEqual([{ result: { ...field, value: HIDDEN_VALUE } }]);
    }
    // Which record is marked says it as well, and so does the place in the list.
    expect(JSON.parse(withoutFieldValues(["eval"], JSON.stringify({ selectedIndex: 1, options: records.map((r, i) => ({ ...r, selected: i === 1 })) }), f))).toEqual({ selectedIndex: HIDDEN_VALUE, options: records.map((r) => ({ ...r, selected: HIDDEN_VALUE })) });
    expect(JSON.parse(withoutFieldValues(["eval"], '{"exp_month":11,"width":11}', f))).toEqual({ exp_month: HIDDEN_VALUE, width: 11 });
  });
  test("the choice is hidden after its field's name, and in a row of values", () => {
    const H = HIDDEN_VALUE;
    for (const [said, want] of [
      ["cvc: x\nexp_month: 11\ncity: Paris\n", `cvc: x\nexp_month: ${H}\ncity: Paris\n`],
      ["exp_month=11&city=Paris", `exp_month=${H}&city=Paris`],
      ["Expiration month: November", `Expiration month: ${H}`],
      ["exp_month 11", `exp_month ${H}`],
      ["OctoberNovemberDecember exp_month: 11", `OctoberNovemberDecember exp_month: ${H}`],
      ["Ada\n11\nParis", `Ada\n${H}\nParis`],
      ["Ada, 11, Paris", `Ada, ${H}, Paris`],
      ['{"form":"exp_month=11"}', `{"form":"exp_month=${H}"}`],
    ]) expect(withoutFieldValues(["eval"], said, f)).toBe(want);
    for (const whole of ["exp_month: October, November, December", "10\n11\n12", "Room 11 opens in November", "Rows: 11 of 40"]) expect(withoutFieldValues(["eval"], whole, f)).toBe(whole);
    const first = { ...f, choices: [{ ...f.choices[0], chosen: ["October", "10"] }] };
    expect(withoutFieldValues(["eval"], "exp_month: October, November, December", first)).toBe("exp_month: October, November, December");
  });
  test("HTML keeps every option and loses the mark on the chosen one", () => {
    const html = '<select name="exp"><option value="10">October</option><option value="11" selected="">November</option><option value="12">December</option></select><select><option selected="">Large</option></select>';
    const want = html.replace(' selected="">November', ">November");
    expect(withoutFieldValues(["get", "html", "form"], html, f)).toBe(want);
    expect(JSON.parse(withoutFieldValues(["get", "html", "form", "--json"], JSON.stringify({ data: { html } }), f)).data.html).toBe(want);
  });
  test("a snapshot in a batch, or behind a leading option, keeps every option's name", () => {
    const tree = '- combobox "Month" [expanded=false, ref=e1]: November\n  - option "October" [ref=e2]\n  - option "November" [selected, ref=e3]\n  - option "December" [ref=e4]';
    const want = tree.replace(": November", `: ${HIDDEN_VALUE}`).replace("selected, ", "");
    expect(withoutBatchValues(tree, f)).toBe(want);
    const refs = Object.fromEntries(names.map((name, i) => [`e${i + 2}`, { role: "option", name }]));
    const said = JSON.stringify({ data: { refs, snapshot: tree } });
    for (const out of [withoutFieldValues(["snapshot"], said, f), withoutBatchValues(said, f)]) expect(JSON.parse(out)).toEqual({ data: { refs, snapshot: want } });
  });
});
