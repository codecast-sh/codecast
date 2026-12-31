/**
 * A card form in cross-origin frames, against a real renderer: the page the
 * leak was found on, rebuilt with a published test number. The top page, the
 * card frame, a frame nested in it and a payment provider's frame are each
 * another site, so each runs in a renderer the top page cannot read.
 *
 * Skipped where Chrome is absent; fieldValues.test.ts covers the wiring there.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { CdpConnection } from "./cdp.js";
import { readFieldValues, recordingForReading, withFieldsMasked } from "./fieldValues.js";
import { attachToTarget, type PageSession } from "./instance.js";
import { tabFrames } from "./oopif.js";
import { snapshotPage } from "./snapshot.js";
import { findChromeBinary } from "../workspace/chrome.js";
import { loadScaledMs } from "../test-helpers/machineLoad.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

const chrome = findChromeBinary();
const PAN = "4242 4242 4242 4242";
/** A ref is a random number, which can hold the digits of a value. The page's port can too. */
const withoutRefs = (text: string) => text.replace(/#e\d+|(?<=\.(?:test|com)):\d+/g, "");

/** The characters a PDF can show, from the tables that map its glyphs back to text. */
function pdfLetters(pdf: Buffer): string {
  let out = "";
  for (let at = 0; (at = pdf.indexOf("stream", at)) >= 0; at += 6) {
    if (pdf.subarray(at - 3, at).toString() === "end") continue;
    const start = pdf.indexOf("\n", at) + 1;
    let text = "";
    try {
      text = zlib.inflateSync(pdf.subarray(start, pdf.indexOf("endstream", start))).toString("latin1");
    } catch {
      continue; // not a deflated stream
    }
    if (!text.includes("begincmap")) continue;
    for (const [, block] of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const [, to] of block.matchAll(/<\w+>\s*<(\w{4})>/g)) out += String.fromCharCode(parseInt(to, 16));
    for (const [, block] of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const [, a, b, to] of block.matchAll(/<(\w+)>\s*<(\w+)>\s*<(\w{4})>/g)) for (let i = 0; i <= parseInt(b, 16) - parseInt(a, 16); i++) out += String.fromCharCode(parseInt(to, 16) + i);
    }
  }
  return out;
}

const pages = (port: number): Record<string, string> => ({
  "/": `<label>Email <input value="ada@a.test"></label><label>Card <input autocomplete="cc-number"></label>
    <iframe src="http://card.test:${port}/card" width=500 height=300></iframe><iframe src="http://fields.tokenex.com:${port}/provider"></iframe>`,
  "/card": `<label>Card number <input autocomplete="cc-number" value="${PAN}"></label><label>Expiry <input autocomplete="cc-exp" value="12 / 34"></label>
    <label>Password <input type="password" value="hunter2secret"></label><label>City <input value="Paris"></label>
    <iframe src="http://nested.test:${port}/nested"></iframe>`,
  "/nested": `<label>Security code <input autocomplete="cc-csc" value="737"></label><div id="host"></div>
    <script>host.attachShadow({ mode: "open" }).innerHTML = '<label>Account password <input type="password" value="in-shadow-9"></label>'</script>`,
  "/labels": `<label for=":r1:">Expiry date</label><input id=":r1:" value="12/34"><label>Security code <input value="737"></label><input placeholder="CVV" value="905">
    <span id="otp">One-time code</span><input aria-labelledby="otp" value="482913"><label for=":r2:">Password</label><input id=":r2:" value="Tr0ub4dor9">
    <label>Pin this note <input value="on top"></label><label>City <select><option>Card number<option selected>Paris</select></label>`,
  "/dropdown": `<label>Card <input autocomplete="cc-number" value="${PAN}"></label><label>Month <select name="exp_month"><option>10 - October<option selected>11 - November</select></label><label>City <input value="Paris"></label>`,
  "/dates": `<label>Password <input type="password" value="hunter2secret"></label><label>Birthday <input type="date" value="1990-04-21"></label><label>Call at <input type="time" value="14:30"></label>
    <label>Visit <input type="date"></label><label>Expiry <input type="month" name="exp" value="2034-12"></label>`,
  "/provider": `<label>Postcode <input value="SW1A 1AA"></label>`,
});

describe.skipIf(!chrome)("payment fields in cross-origin frames", () => {
  let server: http.Server;
  let proc: ChildProcess;
  let conn: CdpConnection;
  let page: PageSession;
  let userDataDir: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>${pages((server.address() as { port: number }).port)[req.url ?? "/"] ?? ""}`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://shop.test:${(server.address() as { port: number }).port}/`;
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-fields-"));
    proc = spawn(chrome!, [
      "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu",
      "--site-per-process", "--host-resolver-rules=MAP * 127.0.0.1", "about:blank",
    ], { stdio: "ignore" });
    const portFile = path.join(userDataDir, "DevToolsActivePort");
    let port = 0;
    await pollUntil(() => {
      try {
        port = parseInt(fs.readFileSync(portFile, "utf-8").split("\n")[0] ?? "", 10) || 0;
      } catch {
        /* not up yet */
      }
      return port > 0;
    }, "headless Chrome reporting its debugging port", { ms: 20_000, every: 100 });
    conn = await CdpConnection.fromPort(port);
    const { targetId } = await conn.send<{ targetId: string }>("Target.createTarget", { url });
    page = await attachToTarget(conn, targetId);
    await pollUntil(async () => {
      const f = await readFieldValues(page);
      return f.secret.includes("737") && f.framed.length > 0;
    }, "every frame to load", { ms: 20_000, every: 100 });
  }, loadScaledMs(60_000));

  afterAll(async () => {
    conn?.close();
    proc?.kill();
    server?.close();
    await new Promise((r) => (proc && proc.exitCode === null ? proc.once("exit", r) : r(null)));
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test("every frame is read, each field filed by what it declares", async () => {
    const f = await readFieldValues(page);
    expect(f.unread).toBe(false);
    expect(f.secret.sort()).toEqual([PAN, "12 / 34", "hunter2secret", "737", "in-shadow-9"].sort());
    expect(f.framed).toEqual(["SW1A 1AA"]);
    expect(f.open.sort()).toEqual(["Paris", "ada@a.test"]);
  }, loadScaledMs(20_000));

  test("a snapshot hides them by default and says which fields are filled", async () => {
    const text = withoutRefs((await snapshotPage(page)).text);
    for (const v of ["4242", "12 / 34", "737", "SW1A", "hunter2", "in-shadow"]) expect(text).not.toContain(v);
    expect(text).toMatch(/textbox "Card number" value="\[filled, hidden\]"/);
    expect(text).toMatch(/textbox "Security code" value="\[filled, hidden\]"/);
    expect(text).toMatch(/textbox "Postcode" value="\[filled, hidden\]"/);
    expect(text).toMatch(/textbox "Card" \[empty\]/);
    expect(text).toContain('value="Paris"');
  }, loadScaledMs(20_000));

  test("--redact-values reaches the ordinary fields of every frame", async () => {
    const text = withoutRefs((await snapshotPage(page, { redactValues: true })).text);
    for (const v of ["ada@a.test", "Paris", "4242", "737"]) expect(text).not.toContain(v);
  }, loadScaledMs(20_000));

  test("a screenshot is taken with the fields drawn as dots, and the page is put back", async () => {
    const styles = async () => {
      const out: string[] = [];
      for (const f of (await tabFrames(page)).frames) {
        const r = await conn.send<any>("Runtime.evaluate", { expression: "[...document.querySelectorAll('input')].map((i) => i.getAttribute('style')).join('|')", returnByValue: true }, f.sessionId);
        out.push(r.result.value);
      }
      return out.sort();
    };
    const before = await styles();
    const during = await withFieldsMasked(page, async (masked) => {
      expect(masked).toBe(true);
      return styles();
    });
    expect(during.join("|").match(/disc/g)).toHaveLength(6);
    expect(await styles()).toEqual(before);
  }, loadScaledMs(20_000));

  test("fields named only by a label or a placeholder are read as sensitive too", async () => {
    const { targetId } = await conn.send<{ targetId: string }>("Target.createTarget", { url: `http://shop.test:${(server.address() as { port: number }).port}/labels` });
    const tab = await attachToTarget(conn, targetId);
    let f = await readFieldValues(tab);
    await pollUntil(async () => (f = await readFieldValues(tab)).open.includes("Paris"), "the labelled form to load", { ms: 20_000, every: 100 });
    expect(f.secret.sort()).toEqual(["12/34", "737", "905", "482913", "Tr0ub4dor9"].sort());
    expect(f.open.sort()).toEqual(["Paris", "on top"]);
  }, loadScaledMs(40_000));

  test("a date beside a password shows its parts, an empty one is empty, and a card's expiry stays hidden", async () => {
    const { targetId } = await conn.send<{ targetId: string }>("Target.createTarget", { url: `http://shop.test:${(server.address() as { port: number }).port}/dates` });
    const tab = await attachToTarget(conn, targetId);
    let text = "";
    await pollUntil(async () => (text = withoutRefs((await snapshotPage(tab)).text)).includes("spinbutton"), "the dates to load", { ms: 20_000, every: 100 });
    const parts = [...text.matchAll(/spinbutton "([\w/]+) [^"]*" (?:value="([^"]*)"|(\[empty\]))/g)].map((m) => `${m[1]} ${m[2] ?? m[3]}`);
    expect(parts.slice(0, 3).sort()).toEqual(["Day 21", "Month 4", "Year 1990"]);
    expect(parts).toContain("Minutes 30");
    expect(parts.filter((p) => p.endsWith("[empty]")).sort()).toEqual(["Day [empty]", "Month [empty]", "Year [empty]"]);
    expect(parts.filter((p) => p.endsWith("[filled, hidden]")).sort()).toEqual(["Month [filled, hidden]", "Year [filled, hidden]"]);
    expect(text).not.toMatch(/2034|hunter2/);
  }, loadScaledMs(40_000));

  test("a PDF of the page holds neither the dots' values nor a dropdown's choice", async () => {
    const { targetId } = await conn.send<{ targetId: string }>("Target.createTarget", { url: `http://shop.test:${(server.address() as { port: number }).port}/dropdown` });
    const tab = await attachToTarget(conn, targetId);
    let f = await readFieldValues(tab);
    await pollUntil(async () => (f = await readFieldValues(tab)).open.includes("Paris"), "the form to load", { ms: 20_000, every: 100 });
    expect(f.secret).toEqual([PAN]);
    expect(f.choices).toEqual([{ names: ["exp_month"], chosen: ["11 - November", "11 - November"], options: ["10 - October", "11 - November"], values: ["10 - October", "11 - November"] }]);
    // Text in a PDF is glyph numbers, so its fonts say which letters the file holds: "v" and "4" are only in the two values.
    const letters = async () => {
      const { data } = await conn.send<{ data: string }>("Page.printToPDF", {}, tab.sessionId, loadScaledMs(20_000));
      return pdfLetters(Buffer.from(data, "base64"));
    };
    const open = await letters();
    expect(open).toContain("v");
    expect(open).toContain("4");
    const masked = await withFieldsMasked(tab, letters);
    expect(masked).toContain("P");
    expect(masked).not.toContain("v");
    expect(masked).not.toContain("4");
  }, loadScaledMs(60_000));

  test("what the page logged, threw and asked prints without them", async () => {
    const rec = await recordingForReading(page, {
      armed: true, late: false, network: [{ t: 0, ms: 1, method: "GET", url: "https://a.test/?number=4242424242424242", status: 200, kind: "fetch" }],
      console: [{ t: 0, level: "log", text: "login with hunter2secret" }], errors: [{ t: 0, text: "bad card " + PAN, stack: "Error: 737\n at hunter2secret" }],
      dialogs: [{ t: 0, kind: "alert", message: "cvc 737" }],
    });
    expect(JSON.stringify(rec)).not.toMatch(/4242|737|hunter2/);
    expect(rec.console[0].text).toStartWith("login with ");
  });
});
