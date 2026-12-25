import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  EMPTY_VALUE, FIELD_VALUE_MAX, fieldValueHider, HIDDEN_VALUE, hideFieldValues, hideInTitle, hideFieldValuesInOutput, looksLikeCard, looksLikeToken, NO_FIELDS, redactHar, redactHarFile,
  redactNetworkOutput, hideUrlFields, Redactor, SECRET_NAME, sweepFieldValues, UNREAD_FIELDS, type FieldValues,
} from "./redaction.js";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXZhbHVl";

describe("Redactor headers", () => {
  test("authorization keeps its scheme, the credential goes", () => {
    const r = new Redactor();
    expect(r.header("Authorization", `Bearer ${JWT}`)).toBe("Bearer [REDACTED_1]");
    expect(r.header("proxy-authorization", "Basic dXNlcjpwYXNz")).toBe("Basic [REDACTED_2]");
  });

  test("cookie values go, names and set-cookie attributes stay", () => {
    const r = new Redactor();
    expect(r.header("Cookie", "sid=abc123; theme=dark")).toBe("sid=[REDACTED_1]; theme=[REDACTED_2]");
    expect(r.header("set-cookie", "sid=abc123; Path=/; HttpOnly; SameSite=Lax; Max-Age=60")).toBe(
      "sid=[REDACTED_1]; Path=/; HttpOnly; SameSite=Lax; Max-Age=60",
    );
  });

  test("every cookie of several Set-Cookie headers sent as one goes", () => {
    const expires = "Expires=Wed, 23 Dec 2026 10:00:00 GMT";
    for (const sep of ["\n", "\r\n", ", ", ","]) {
      const said = new Redactor().header("Set-Cookie", [`sid=SECRET1; ${expires}; Path=/`, "refresh=SECRET2; Path=/; HttpOnly", "third=SECRET3"].join(sep));
      expect(said).toBe([`sid=[REDACTED_1]; ${expires}; Path=/`, "refresh=[REDACTED_2]; Path=/; HttpOnly", "third=[REDACTED_3]"].join(sep));
    }
    expect(redactNetworkOutput(JSON.stringify({ data: { responseHeaders: { "set-cookie": "sid=SECRET1; Path=/\nrefresh=SECRET2; Path=/" } } }), NO_FIELDS)).not.toContain("SECRET");
  });

  test("a cookie without a name goes too, and an attribute without a value stays", () => {
    const h = (name: string, value: string) => new Redactor().header(name, value);
    expect(h("Cookie", "SECRET1; a=SECRET2; =SECRET3")).toBe("[REDACTED_1]; a=[REDACTED_2]; =[REDACTED_3]");
    expect(h("Set-Cookie", "SECRET1; Path=/; HttpOnly; Secure\n=SECRET2; Secure")).toBe("[REDACTED_1]; Path=/; HttpOnly; Secure\n=[REDACTED_2]; Secure");
  });

  test("csrf, api key and token-named headers go; ordinary headers stay", () => {
    const r = new Redactor();
    expect(r.header("X-CSRF-Token", "t1")).toBe("[REDACTED_1]");
    expect(r.header("x-api-key", "k1")).toBe("[REDACTED_2]");
    expect(r.header("X-Session-Id", "s1")).toBe("[REDACTED_3]");
    expect(r.header("Content-Type", "application/json")).toBe("application/json");
    expect(r.header("Accept-Language", "en")).toBe("en");
  });

  test("the same value gets the same placeholder everywhere", () => {
    const r = new Redactor();
    const a = r.header("Authorization", `Bearer ${JWT}`);
    const b = r.header("x-auth-token", JWT);
    expect(a.split(" ")[1]).toBe(b);
  });
});

describe("SECRET_NAME", () => {
  test("credential names match; author, :authority and token counts do not", () => {
    for (const n of ["authorization", "Authorisation", "x-auth-token", "oauth_state", "www-authenticate", "access_token", "id_token", "tokens", "refreshToken", "csrf", "session_id"]) {
      expect([n, SECRET_NAME.test(n)]).toEqual([n, true]);
    }
    for (const n of ["author", "authors", "co_author", ":authority", "authority", "max_tokens", "maxTokens", "prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "num_tokens"]) {
      expect([n, SECRET_NAME.test(n)]).toEqual([n, false]);
    }
  });

  test("an author or an HTTP/2 authority is not swept out of the rest of a HAR", () => {
    const har = { log: { entries: [{ request: { url: "https://api.example.com/posts", headers: [{ name: ":authority", value: "api.example.com" }], postData: { mimeType: "application/json", text: JSON.stringify({ author: "Ada Lovelace", max_tokens: 4096 }) } }, response: { content: { mimeType: "text/html", text: "<p>By Ada Lovelace</p>" } } }] } };
    expect(redactHar(har)).toBe(0);
    expect(JSON.stringify(har)).toContain("By Ada Lovelace");
    expect(har.log.entries[0].request.url).toBe("https://api.example.com/posts");
  });
});

describe("Redactor URLs and bodies", () => {
  test("query and fragment fields by name; untouched pairs keep their encoding", () => {
    const r = new Redactor();
    expect(r.url("https://a.test/cb?code=xyz&state=ok&q=a%20b#access_token=tok&x=1")).toBe(
      "https://a.test/cb?code=[REDACTED_1]&state=ok&q=a%20b#access_token=[REDACTED_2]&x=1",
    );
  });

  test("token-like path segments go, slugs and uuids stay", () => {
    const r = new Redactor();
    expect(r.url(`https://a.test/reset/${JWT}/confirm`)).toBe("https://a.test/reset/[REDACTED_1]/confirm");
    expect(r.url("https://a.test/how-to-install-the-browser-extension")).toBe("https://a.test/how-to-install-the-browser-extension");
    expect(r.url("https://a.test/item/123e4567-e89b-12d3-a456-426614174000")).toContain("123e4567");
    expect(looksLikeToken("a1b2c3d4e5f60718293a4b5c6d7e8f90")).toBe(true);
  });

  test("form, JSON and multipart bodies by field name, password and OTP included", () => {
    const r = new Redactor();
    expect(r.body("email=a%40b.test&password=hunter2&otp=123456", "application/x-www-form-urlencoded")).toBe(
      "email=a%40b.test&password=[REDACTED_1]&otp=[REDACTED_2]",
    );
    expect(JSON.parse(r.body(JSON.stringify({ user: "ada", auth: { pin: 4321, remember: true } }), "application/json"))).toEqual({
      user: "ada",
      auth: { pin: "[REDACTED_3]", remember: true },
    });
    const mp = '--B\r\nContent-Disposition: form-data; name="user"\r\n\r\nada\r\n--B\r\nContent-Disposition: form-data; name="passcode"\r\n\r\nsecret9\r\n--B--\r\n';
    expect(r.body(mp, "multipart/form-data; boundary=B")).toBe(mp.replace("secret9", "[REDACTED_4]"));
  });
});

describe("redactHar", () => {
  const har = () => ({
    log: {
      version: "1.2",
      entries: [
        {
          request: {
            method: "POST",
            url: "https://a.test/login",
            headers: [{ name: "Content-Type", value: "application/x-www-form-urlencoded" }, { name: "Cookie", value: "pre=v1abcdef" }],
            cookies: [{ name: "pre", value: "v1abcdef" }],
            queryString: [],
            postData: {
              mimeType: "application/x-www-form-urlencoded",
              text: "email=ada%40a.test&password=correct-horse",
              params: [{ name: "email", value: "ada@a.test" }, { name: "password", value: "correct-horse" }],
            },
          },
          response: {
            status: 200,
            headers: [{ name: "Set-Cookie", value: "sid=SESS1234567; Path=/; HttpOnly" }],
            cookies: [{ name: "sid", value: "SESS1234567" }],
            redirectURL: "",
            content: { mimeType: "application/json", text: JSON.stringify({ access_token: "tok_ABCDEFG", user: "ada" }) },
          },
        },
        {
          request: {
            method: "GET",
            // The token echoed under a name that does not look secret.
            url: "https://a.test/api/me?t=tok_ABCDEFG",
            headers: [{ name: "Authorization", value: "Bearer tok_ABCDEFG" }],
            queryString: [{ name: "t", value: "tok_ABCDEFG" }],
          },
          response: {
            status: 200,
            headers: [],
            content: { mimeType: "text/html", text: "<p>your session is SESS1234567</p>" },
          },
        },
      ],
    },
  });

  test("no secret survives anywhere in the file, and placeholders correlate", () => {
    const h = har();
    const n = redactHar(h);
    const text = JSON.stringify(h);
    for (const secret of ["correct-horse", "SESS1234567", "tok_ABCDEFG", "v1abcdef"]) expect(text).not.toContain(secret);
    expect(n).toBeGreaterThanOrEqual(4);
    const e = h.log.entries;
    const tok = JSON.parse(e[0].response.content.text).access_token;
    expect(e[1].request.headers[0].value).toBe(`Bearer ${tok}`);
    expect(e[1].request.url).toBe(`https://a.test/api/me?t=${tok}`);
    // Non-secret values stay readable.
    expect(text).toContain("ada@a.test");
    expect(e[0].request.postData!.params![0].value).toBe("ada@a.test");
  });

  test("a file round trip rewrites in place; a non-HAR file is left alone", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-har-"));
    try {
      const file = path.join(dir, "x.har");
      fs.writeFileSync(file, JSON.stringify(har()));
      expect(redactHarFile(file, fs)).toBeGreaterThan(0);
      expect(fs.readFileSync(file, "utf-8")).not.toContain("correct-horse");
      const other = path.join(dir, "y.har");
      fs.writeFileSync(other, "not json");
      expect(redactHarFile(other, fs)).toBeNull();
      expect(fs.readFileSync(other, "utf-8")).toBe("not json");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("keys by name and by shape, and beacon bodies", () => {
  const GOOGLE = "AIzaSyFAKEC1x9Qm7Lr2Vt8Wn5Hk3Jp6Ye0Zu1a"; // shape only, not a real key

  test("?key= and a Google API key under any name are redacted in the first pass", () => {
    const r = new Redactor();
    expect(r.url(`https://maps.test/api/js?key=${GOOGLE}&v=3`)).toBe("https://maps.test/api/js?key=[REDACTED_1]&v=3");
    expect(r.url(`https://maps.test/api/js?client=${GOOGLE}`)).toBe("https://maps.test/api/js?client=[REDACTED_1]");
    expect(r.params([{ name: "q", value: GOOGLE }])[0].value).toBe("[REDACTED_1]");
  });

  test("a text/plain beacon carrying JSON or form pairs is read by its shape", () => {
    const r = new Redactor();
    expect(JSON.parse(r.body(JSON.stringify({ event: "view", token: "tok-abcdef123456" }), "text/plain;charset=UTF-8"))).toEqual({
      event: "view",
      token: "[REDACTED_1]",
    });
    expect(r.body("event=view&session=sess-998877665544", "text/plain")).toBe("event=view&session=[REDACTED_2]");
    expect(r.body("just a sentence = not pairs", "text/plain")).toBe("just a sentence = not pairs");
  });

  test("a HAR beacon's secret is gone without relying on the value appearing elsewhere", () => {
    const har = {
      log: {
        entries: [
          { request: { url: "https://t.test/beacon", postData: { mimeType: "text/plain", text: '{"auth":"unique-secret-998877"}' } } },
        ],
      },
    };
    expect(redactHar(har)).toBe(1);
    expect(JSON.stringify(har)).not.toContain("unique-secret-998877");
  });
});

const fields = (f: Partial<FieldValues>): FieldValues => ({ ...NO_FIELDS, present: !!f.secret?.length, ...f });
const PAN = "4242 4242 4242 4242"; // Stripe's published test number

describe("hideFieldValues", () => {
  // What the engine printed for a card form in a cross-origin frame.
  const CHECKOUT = [
    '- heading "Checkout" [level=1, ref=e1]',
    '- textbox "Email" [ref=e4]: ada@a.test',
    '  - StaticText "ada@a.test"',
    "- Iframe [ref=e3]",
    "  - form",
    `    - textbox "Card number" [ref=e7]: ${PAN}`,
    `      - StaticText "${PAN}"`,
    '    - textbox "Expiry" [ref=e8]: 12 / 34',
    '      - StaticText "12 / 34"',
    '    - textbox "Security code" [ref=e737]: 737',
    '      - StaticText "737"',
    '    - textbox "Password" [ref=e10]: •••••••••••••',
    '    - textbox "Name on card" [ref=e11]',
  ].join("\n");
  const known = fields({ secret: [PAN, "12 / 34", "737", "hunter2secret"], open: ["ada@a.test"] });

  test("card details and passwords read as filled, empty fields as empty, the rest stays", () => {
    expect(hideFieldValues(CHECKOUT, known)).toBe([
      '- heading "Checkout" [level=1, ref=e1]',
      '- textbox "Email" [ref=e4]: ada@a.test',
      '  - StaticText "ada@a.test"',
      "- Iframe [ref=e3]",
      "  - form",
      `    - textbox "Card number" [ref=e7]: ${HIDDEN_VALUE}`,
      `    - textbox "Expiry" [ref=e8]: ${HIDDEN_VALUE}`,
      `    - textbox "Security code" [ref=e737]: ${HIDDEN_VALUE}`,
      `    - textbox "Password" [ref=e10]: ${HIDDEN_VALUE}`,
      `    - textbox "Name on card" [ref=e11]: ${EMPTY_VALUE}`,
    ].join("\n"));
  });

  test("a page whose frames could not be read hides every value it cannot account for", () => {
    const out = hideFieldValues(CHECKOUT, UNREAD_FIELDS);
    for (const v of [PAN, "12 / 34", ": 737", "ada@a.test"]) expect(out).not.toContain(v);
    // A field that was read as ordinary stays.
    expect(hideFieldValues(CHECKOUT, { ...UNREAD_FIELDS, open: ["ada@a.test"] })).toContain("[ref=e4]: ada@a.test");
  });

  test("--redact-values hides ordinary fields too, the chosen option included", () => {
    const text = '- textbox "City" [ref=e1]: Paris\n- combobox "Size" [expanded=false, ref=e2]: Large\n- option "Large" [selected, ref=e3]\n- button "Go" [ref=e4]\n- generic "my note" [ref=e5] editable [contenteditable]: my note';
    expect(hideFieldValues(text, fields({ open: ["Paris", "Large", "my note"] }), { all: true })).toBe(
      `- textbox "City" [ref=e1]: ${HIDDEN_VALUE}\n- combobox "Size" [expanded=false, ref=e2]: ${HIDDEN_VALUE}\n- option "Large" [ref=e3]\n- button "Go" [ref=e4]\n- generic "${HIDDEN_VALUE}" [ref=e5] editable [contenteditable]: ${HIDDEN_VALUE}`,
    );
  });

  test("a date input's parts and an expiry select's choice go with their value", () => {
    const text = [
      '- DateTime "Exp": 2034-12', "  - generic", '    - spinbutton "Month Month" [ref=e14]: 12', '      - StaticText "December"', '  - button "Show month picker" [ref=e9]',
      '- combobox "Month" [expanded=false, ref=e8]: 03', "  - MenuListPopup", '    - option "03" [selected, ref=e11]', '    - option "04" [ref=e12]',
    ].join("\n");
    const out = hideFieldValues(text, fields({ secret: ["2034-12"], choices: [{ names: [], chosen: ["03"], options: ["03", "04"], values: ["03", "04"] }] }));
    expect(out).toBe([
      `- DateTime "Exp": ${HIDDEN_VALUE}`, `    - spinbutton "Month Month" [ref=e14]: ${HIDDEN_VALUE}`, '  - button "Show month picker" [ref=e9]',
      `- combobox "Month" [expanded=false, ref=e8]: ${HIDDEN_VALUE}`, '    - option "03" [ref=e11]', '    - option "04" [ref=e12]',
    ].join("\n"));
  });

  test("the parts of a date are read as one field", () => {
    const row = (label: string, v: string | number, i: number) => `- spinbutton "${label} ${label}${i > 3 ? " (2nd)" : ""}" [ref=e${i}]: ${v}`;
    const tree = (a: Array<string | number>, b: Array<string | number>) => ["Month", "Day", "Year"].map((l, i) => row(l, a[i], i + 1)).concat('- button "Show date picker" [ref=e9]', ["Month", "Year"].map((l, i) => row(l, b[i], i + 4))).join("\n");
    const H = HIDDEN_VALUE;
    const f = fields({ present: true, open: ["4"], dates: { open: ["1990-04-21"], hidden: ["2034-04"] } });
    expect(hideFieldValues(tree([4, 21, 1990], [4, 2034]), f)).toBe(tree([4, 21, 1990], [H, H]));
    expect(hideFieldValues(tree([4, 21, 1990], [4, 2034]), f, { all: true })).toBe(tree([H, H, H], [H, H]));
    expect(hideFieldValues(tree([0, 0, 0], [0, 0]), f)).toBe(tree(["[empty]", "[empty]", "[empty]"], ["[empty]", "[empty]"]));
    // Half typed: what is there shows, unless the half typed date may be the card's.
    expect(hideFieldValues(tree([4, 0, 0], [0, 0]), fields({ present: true, dates: { open: ["?"], hidden: [] } }))).toBe(tree([4, "[empty]", "[empty]"], ["[empty]", "[empty]"]));
    expect(hideFieldValues(tree([0, 0, 0], [4, 0]), fields({ present: true, dates: { open: ["?"], hidden: ["?"] } }))).toBe(tree(["[empty]", "[empty]", "[empty]"], [H, "[empty]"]));
    // A date no frame accounts for is hidden, and a page with nothing to hide is left as it is.
    expect(hideFieldValues(tree([5, 21, 1990], [1, 2]), f)).toBe(tree([H, H, H], [H, H]));
    expect(hideFieldValues(tree([4, 21, 1990], [0, 0]), fields({ dates: { open: ["1990-04-21"], hidden: [] } }))).toBe(tree([4, 21, 1990], [0, 0]));
  });

  test("a hidden dropdown keeps every option's name, so none is told by its absence", () => {
    const names = ["10 - October", "11 - November", "12 - December"];
    const list = (indent: string, chosen: string) => names.map((n, i) => `${indent}- option "${n}" [${n === chosen ? "selected, " : ""}ref=e${i + 2}]`);
    const secret = fields({ choices: [{ names: [], chosen: [names[1]], options: names, values: names }] });
    const nested = [`- combobox "Month" [expanded=false, ref=e1]: ${names[1]}`, ...list("    ", names[1])];
    const flat = [`- combobox "Month" [expanded=false, ref=e1]: ${names[1]}`, ...list("", names[1])];
    const listbox = ['- listbox "Month" [ref=e1]', ...list("  ", names[1]), '- button "Pay" [ref=e9]'];
    const flatListbox = ['- listbox "Month" [ref=e1]', ...list("", names[1]), '- button "Pay" [ref=e9]'];
    expect(hideFieldValues(nested.join("\n"), secret)).toBe([`- combobox "Month" [expanded=false, ref=e1]: ${HIDDEN_VALUE}`, ...list("    ", "")].join("\n"));
    expect(hideFieldValues(flat.join("\n"), secret)).toBe([`- combobox "Month" [expanded=false, ref=e1]: ${HIDDEN_VALUE}`, ...list("", "")].join("\n"));
    expect(hideFieldValues(listbox.join("\n"), secret)).toBe([`- listbox "Month" [ref=e1]: ${HIDDEN_VALUE}`, ...list("  ", ""), '- button "Pay" [ref=e9]'].join("\n"));
    expect(hideFieldValues(flatListbox.join("\n"), secret)).toBe([`- listbox "Month" [ref=e1]: ${HIDDEN_VALUE}`, ...list("", ""), '- button "Pay" [ref=e9]'].join("\n"));
    // An ordinary dropdown still says what is chosen.
    expect(hideFieldValues(listbox.join("\n"), fields({ open: [names[1]] }))).toBe(listbox.join("\n"));
    expect(hideFieldValues(listbox.join("\n"), fields({ open: [names[1]] }), { all: true })).not.toContain("selected");
  });

  test("a diff does not tell a hidden choice by which options changed", () => {
    const diff = ['-- combobox "Month" [ref=e1]: 10 - October', '+- combobox "Month" [ref=e1]: 11 - November', '-    - option "10 - October" [selected, ref=e2]', '+    - option "10 - October" [ref=e2]', '-    - option "11 - November" [ref=e3]', '+    - option "11 - November" [selected, ref=e3]', '     - option "12 - December" [ref=e4]'].join("\n");
    const out = hideFieldValues(diff, fields({ choices: [{ names: [], chosen: ["11 - November"], options: ["10 - October", "11 - November", "12 - December"], values: ["10", "11", "12"] }] }), { strict: true });
    expect(out).not.toMatch(/October|November/);
  });

  test("a saved card offered under a card field is still hidden", () => {
    expect(hideFieldValues(`- combobox "Card number" [ref=e1]: ${PAN}\n  - option "${PAN}" [ref=e2]`, known)).not.toContain("4242");
  });

  test("a card number in a tab's title is hidden by its shape alone", () => {
    expect(hideInTitle(`Pay ${PAN}`)).toBe(`Pay ${HIDDEN_VALUE}`);
    for (const t of ["Order 1234567890123", "Room 737", "2026-12-23 10:00"]) expect(hideInTitle(t)).toBe(t);
  });

  test("a cell named after the field inside it loses the value, short ones too", () => {
    const out = hideFieldValues('- cell "Code 737"\n  - textbox "Code" [ref=e1]: 737\n- cell "Room 737"', fields({ secret: ["737"] }));
    expect(out).toBe(`- cell "Code ${HIDDEN_VALUE}"\n  - textbox "Code" [ref=e1]: ${HIDDEN_VALUE}\n- cell "Room 737"`);
  });

  test("refs and page text that share digits with a short value stay", () => {
    const text = '- button "Order 1234" [ref=e1234]\n- textbox "PIN" [ref=e7]: 1234\n- StaticText "Your code ends in 1234"';
    expect(hideFieldValues(text, fields({ secret: ["1234"] }))).toBe(text.replace(": 1234", `: ${HIDDEN_VALUE}`));
  });

  test("a value cut by the read, or shortened by the tree, is still hidden", () => {
    const long = "x9".repeat(1500);
    expect(hideFieldValues(`- textbox "Key" [ref=e1]: ${long}`, fields({ secret: [long.slice(0, FIELD_VALUE_MAX)] }))).toBe(`- textbox "Key" [ref=e1]: ${HIDDEN_VALUE}`);
    const pass = "correct horse battery staple and then some";
    expect(hideFieldValues(`- textbox "Phrase" [ref=e2]: ${pass.slice(0, 20)}…`, fields({ secret: [pass] }))).toBe(`- textbox "Phrase" [ref=e2]: ${HIDDEN_VALUE}`);
  });

  test("the built-in driver's lines are read the same way", () => {
    expect(hideFieldValues(`textbox "Card" value="${PAN}" [focused] #e8589934600\n  ${PAN}\ntextbox "Name" #e9`, known)).toBe(
      `textbox "Card" value="${HIDDEN_VALUE}" [focused] #e8589934600\ntextbox "Name" ${EMPTY_VALUE} #e9`,
    );
  });

  test("a diff hides what the page held before, even once the form is gone", () => {
    const diff = `--- before\n+++ after\n@@ -1,3 +1,1 @@\n-- textbox "Card number" [ref=e7]: ${PAN}\n-  - StaticText "${PAN}"\n+- heading "Thanks" [ref=e8]\n\n1 additions, 2 removals, 0 unchanged`;
    const out = hideFieldValues(diff, NO_FIELDS, { strict: true });
    expect(out).not.toContain("4242");
    expect(out).toContain('+- heading "Thanks" [ref=e8]');
    expect(out).toContain("1 additions");
  });

  test("the --json envelope is redacted inside its tree text, refs intact", () => {
    const out = JSON.parse(hideFieldValuesInOutput(JSON.stringify({ data: { refs: { e737: { role: "textbox" } }, snapshot: '- textbox "Code" [ref=e737]: 737' } }), known));
    expect(out.data.snapshot).toBe(`- textbox "Code" [ref=e737]: ${HIDDEN_VALUE}`);
    expect(Object.keys(out.data.refs)).toEqual(["e737"]);
  });
});

describe("fieldValueHider", () => {
  test("a payment frame's fields are hidden, unless the page shows the same value openly", () => {
    const hide = fieldValueHider(fields({ framed: ["SW1A 1AA", "ada@a.test"], open: ["ada@a.test"], present: true }));
    expect([hide("SW1A 1AA"), hide("ada@a.test")]).toEqual([true, false]);
  });

  test("digits no read accounts for are hidden on any page; other text is not", () => {
    const hide = fieldValueHider(NO_FIELDS);
    expect([hide("4242 4242"), hide("12/34"), hide("Paris"), hide("7")]).toEqual([true, true, false, false]);
  });
});

describe("sweepFieldValues", () => {
  test("a card number goes however it is grouped; a short code only where it stands alone", () => {
    const f = fields({ secret: [PAN, "737"] });
    const out = sweepFieldValues('4242424242424242 4242-4242-4242-4242 {"cvc":"737","n":1737}\n737\nroom 737', f);
    expect(out).toBe(`${HIDDEN_VALUE} ${HIDDEN_VALUE} {"cvc":"${HIDDEN_VALUE}","n":1737}\n${HIDDEN_VALUE}\nroom 737`);
  });
});

describe("sweepFieldValues on a short value", () => {
  const f = fields({ secret: ["737", "s3cr3t!", "12 / 34"] });
  const H = HIDDEN_VALUE;
  test("beside its field name", () => {
    expect(sweepFieldValues("cvc=737 pw=s3cr3t! exp=12 / 34\ncvc: 737, pw: s3cr3t!\n[log] 737\n?cvc=737&exp=12%20%2F%2034&x=1", f)).toBe(
      `cvc=${H} pw=${H} exp=${H}\ncvc: ${H}, pw: ${H}\n[log] ${H}\n?cvc=${H}&exp=${H}&x=1`,
    );
  });
  test("in JSON inside a JSON string", () => {
    const inner = JSON.stringify({ cvc: "737", pw: "s3cr3t!", exp: "12 / 34", city: "Paris" });
    for (const text of [inner, JSON.stringify(inner), JSON.stringify({ data: { result: inner } }), JSON.stringify(JSON.stringify(inner))]) {
      const out = sweepFieldValues(text, f);
      for (const v of f.secret) expect(out).not.toContain(v);
      expect(out).toContain("Paris");
      expect(() => JSON.parse(out)).not.toThrow();
    }
  });
  test("a password with a quote in it, however deep it is quoted", () => {
    const pw = 'a"b\\c';
    for (const text of [JSON.stringify([pw]), JSON.stringify(JSON.stringify([pw]))]) {
      expect(JSON.parse(sweepFieldValues(text, fields({ secret: [pw] })))).toEqual(JSON.parse(text.replace(/a.*c/, H)));
    }
  });
  test("after a space, as a log line prints it", () => {
    const g = fields({ secret: ["482913", "s3cr3t!", "12/34", "737", "ab1"] });
    expect(sweepFieldValues("[log] code 482913\n[log] login ada1@a.test s3cr3t!\n[log] 12/34 737\n[log] cvc 737 pw ab1", g)).toBe(
      `[log] code ${H}\n[log] login ada1@a.test ${H}\n[log] ${H} ${H}\n[log] cvc ${H} pw ${H}`,
    );
    const json = JSON.stringify({ text: "code\n482913\t s3cr3t!", args: ["code", "482913"] });
    expect(JSON.parse(sweepFieldValues(json, g))).toEqual({ text: `code\n${H}\t ${H}`, args: ["code", H] });
    expect(sweepFieldValues("order 1482913, 4829130, x482913 [ref=ab1]", g)).toBe("order 1482913, 4829130, x482913 [ref=ab1]");
  });
  test("a bare number in JSON leaves JSON that parses", () => {
    const out = sweepFieldValues(JSON.stringify({ args: [{ value: 737 }, 737, 1737], text: "cvc 737" }, null, 2), f);
    expect(JSON.parse(out)).toEqual({ args: [{ value: H }, H, 1737], text: `cvc ${H}` });
  });
  test("a password HTML writes with entities, alone and in JSON", () => {
    const g = fields({ secret: [`s3cr&t!"<z'`, "a&b"] });
    for (const v of [`s3cr&amp;t!"&lt;z'`, `s3cr&amp;t!&quot;<z'`, `s3cr&amp;t!&quot;&lt;z'`, "s3cr&amp;t!&quot;&lt;z&#39;", "a&amp;b"]) {
      for (const text of [`<input value=${v}>`, JSON.stringify({ html: `<p>${v}</p>` }), JSON.stringify(JSON.stringify([v]))]) {
        expect(sweepFieldValues(text, g)).toContain(H);
        expect(sweepFieldValues(text, g)).not.toMatch(/s3cr|a&amp;b/);
      }
    }
  });
  test("a number in JSON is a value only whole", () => {
    const g = fields({ secret: ["482913", "737", "12345678", "4242 4242 4242 4242"] });
    const kept = '{"x":482913.25,"y":0.737,"z":-737,"e":737e3,"ts":1712345678999}';
    expect(sweepFieldValues(kept, g)).toBe(kept);
    expect(JSON.parse(sweepFieldValues('[482913, 737,12345678,4242424242424242]', g))).toEqual([H, H, H, H]);
  });
  test("in a comma list after an item that ends in a digit", () => {
    expect(sweepFieldValues("Ada,6,737,Paris", f)).toBe(`Ada,6,${H},Paris`);
    expect(sweepFieldValues("6,737,Paris", f)).toBe(`6,${H},Paris`);
    for (const n of ["1,737", "1,737, and more", "1,737,000", "(1,737)"]) expect(sweepFieldValues(n, f)).toBe(n);
    expect(sweepFieldValues("ada1@a.test,Paris1,s3cr3t!,Paris1,737,x", f)).toBe(`ada1@a.test,Paris1,${H},Paris1,${H},x`);
  });
  test("elsewhere the same characters stay", () => {
    const text = "Room 737, order 1737, 737s, 1,737 people [ref=e737]";
    expect(sweepFieldValues(text, f)).toBe(text);
  });
});

describe("card details in requests", () => {
  test("form and JSON bodies lose card fields by name, and a bare number shaped like a card", () => {
    const r = new Redactor();
    expect(r.body("card[number]=4242424242424242&card[cvc]=737&card[exp_month]=12&amount=500", "application/x-www-form-urlencoded")).toBe(
      "card[number]=[REDACTED_1]&card[cvc]=[REDACTED_2]&card[exp_month]=[REDACTED_3]&amount=500",
    );
    expect(JSON.parse(new Redactor().body('{"creditCard":{"number":"4242424242424242","cvv":"737"},"order":{"number":"100045"}}', "application/json"))).toEqual({
      creditCard: { number: "[REDACTED_1]", cvv: "[REDACTED_2]" }, order: { number: "100045" },
    });
    expect([looksLikeCard(PAN), looksLikeCard("4242424242424241"), looksLikeCard("12345")]).toEqual([true, false, false]);
  });

  test("network requests lose them from each address, header and posted body, with --json and without", () => {
    const url = "https://a.test/pay?cvc=737&password=s3cr%26t!xyz&x=1";
    const f = fields({ secret: ["s3cr&t!xyz"] });
    const json = redactNetworkOutput(JSON.stringify({ data: { requests: [{
      url, status: 200, headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: url }, postData: "card[cvc]=737&q=1", responseBody: "you sent s3cr&amp;t!xyz",
    }] } }), f);
    const [r] = JSON.parse(json).data.requests;
    expect(r.postData).toBe("card[cvc]=[REDACTED_1]&q=1".replace("1]", r.postData.match(/_(\d)/)![1] + "]"));
    for (const u of [r.url, r.headers.Referer]) expect(u).toMatch(/^https:\/\/a\.test\/pay\?cvc=\[REDACTED_\d\]&password=\[REDACTED_\d\]&x=1$/);
    expect(r.status).toBe(200);
    expect(json).not.toMatch(/737|s3cr/);
    expect(redactNetworkOutput(`[1.2] POST ${url} (Fetch) 200\n`, NO_FIELDS)).toBe("[1.2] POST https://a.test/pay?cvc=[REDACTED_1]&password=[REDACTED_2]&x=1 (Fetch) 200\n");
  });

  test("a request's sign-in headers are hidden, and so is a token that repeats in its body", () => {
    const f = NO_FIELDS;
    const request = {
      headers: { authorization: "Bearer made-up-bearer", Cookie: "sid=made-up-sid; theme=dark", Accept: "*/*" }, mimeType: "application/json", status: 200,
      responseBody: '{"access_token":"made-up-access","saw":"Bearer made-up-bearer","ok":true}', responseHeaders: { "set-cookie": "sid=made-up-next; Path=/; HttpOnly", "x-auth-token": "made-up-header", Date: "Wed" },
    };
    for (const data of [request, { requests: [request] }]) {
      const out = redactNetworkOutput(JSON.stringify({ data }), f);
      expect(out).not.toMatch(/made-up|dark/);
      const said = JSON.parse(out).data.requests?.[0] ?? JSON.parse(out).data;
      expect(said.headers).toMatchObject({ Accept: "*/*" });
      expect(said.headers.authorization).toMatch(/^Bearer \[REDACTED_\d\]$/);
      expect(said.headers.Cookie).toMatch(/^sid=\[REDACTED_\d\]; theme=\[REDACTED_\d\]$/);
      expect(said.responseHeaders["set-cookie"]).toMatch(/^sid=\[REDACTED_\d\]; Path=\/; HttpOnly$/);
      expect(JSON.parse(said.responseBody).ok).toBe(true);
    }
    const plain = redactNetworkOutput("https://a.test/api\n  Authorization: Bearer made-up-bearer\n  Cookie: sid=made-up-sid\n  Accept: */*\n", f);
    expect(plain).toBe("https://a.test/api\n  Authorization: Bearer [REDACTED_1]\n  Cookie: sid=[REDACTED_2]\n  Accept: */*\n");
  });

  test("a login's fields by the names sites use, once the page that held them is gone", () => {
    const H = HIDDEN_VALUE;
    for (const n of ["pass", "user_pass", "pw", "pwd", "password1", "newpassword", "userpassword", "pass2", "cvc2", "expiry", "expiration", "expiryDate", "expirationDate", "pin", "exp", "otp", "ssn", "cardNumber", "expMonth", "passwort"]) {
      expect(hideUrlFields(`https://a.test/got?name=ada&${n}=Zebra77kk`)).toBe(`https://a.test/got?name=ada&${n}=${H}`);
      expect(new Redactor().body(`name=ada&${n}=Zebra77kk`, "application/x-www-form-urlencoded")).toBe(`name=ada&${n}=[REDACTED_1]`);
      expect(new Redactor().json({ name: "ada", [n]: "Zebra77kk" })).toEqual({ name: "ada", [n]: "[REDACTED_1]" });
    }
    const kept = "https://a.test/?passenger=ada&passport=x1&passType=day&compass=n&pinned=1&expand=all&spin=2&export=csv";
    expect(hideUrlFields(kept)).toBe(kept);
    expect(new Redactor().url(kept)).toBe(kept);
  });

  test("a bare number in an address only when it is a card", () => {
    expect(hideUrlFields("https://a.test/got?number=4242+4242+4242+4242&pan=4242424242424242&card=gold&number=100045&expiry=12%2F34")).toBe(
      `https://a.test/got?number=${HIDDEN_VALUE}&pan=${HIDDEN_VALUE}&card=gold&number=100045&expiry=${HIDDEN_VALUE}`);
  });

  test("an address keeps everything but its password and card fields", () => {
    const H = HIDDEN_VALUE;
    expect(hideUrlFields("  https://a.test/p?code=abc&token=t1&password=hunter2&card%5Bnumber%5D=4242#cvc=737")).toBe(
      `  https://a.test/p?code=abc&token=t1&password=${H}&card%5Bnumber%5D=${H}#cvc=${H}`);
    const done = `https://a.test/?password=${H}&cvc=[REDACTED_1]`;
    expect(hideUrlFields(done)).toBe(done);
  });
});
