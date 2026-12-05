import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { REDACTED_MAIL_REF, mailEventRef, mailFilterAdmits, parseWhiskMailEnvelope, verifyWhiskSignature } from "./whiskEvents";

const SECRET = "whisk-app-secret";
const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const sign = (ts: string, body: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;

const envelope = {
  type: "mail.received",
  app_session: "k17abc",
  whisk_user_id: "j57whisk",
  account_email: "ash@example.dev",
  thread_id: "18c2f0a1b2",
  message_id: "18c2f0a1b3",
  from: { email: "ada@lovelace.org", name: "Ada Lovelace" },
  subject: "The engine notes",
  received_at: NOW,
};

describe("verifyWhiskSignature", () => {
  const body = JSON.stringify(envelope);
  test("accepts Whisk's signature over timestamp.body", async () => {
    expect(await verifyWhiskSignature(SECRET, TS, sign(TS, body), body, NOW)).toBe(true);
  });
  test("refuses another secret, a changed body, a stale timestamp, and anything missing", async () => {
    expect(await verifyWhiskSignature(SECRET, TS, sign(TS, body, "other"), body, NOW)).toBe(false);
    expect(await verifyWhiskSignature(SECRET, TS, sign(TS, body), body.replace("Ada", "Eve"), NOW)).toBe(false);
    const old = String(NOW / 1000 - 600);
    expect(await verifyWhiskSignature(SECRET, old, sign(old, body), body, NOW)).toBe(false);
    expect(await verifyWhiskSignature(undefined, TS, sign(TS, body), body, NOW)).toBe(false);
    expect(await verifyWhiskSignature(SECRET, null, sign(TS, body), body, NOW)).toBe(false);
    expect(await verifyWhiskSignature(SECRET, TS, null, body, NOW)).toBe(false);
  });
});

describe("parseWhiskMailEnvelope", () => {
  test("keeps the envelope's fields and drops anything else, a body included", () => {
    const parsed = parseWhiskMailEnvelope({ ...envelope, body_text: "the whole letter" });
    expect(parsed).toEqual(envelope as any);
    expect(JSON.stringify(parsed)).not.toContain("the whole letter");
  });
  test("refuses a wrong type and ids that could break a command line", () => {
    expect(parseWhiskMailEnvelope({ ...envelope, type: "other" })).toBeNull();
    expect(parseWhiskMailEnvelope({ ...envelope, thread_id: "x; rm -rf ~" })).toBeNull();
    expect(parseWhiskMailEnvelope({ ...envelope, from: undefined })).toBeNull();
  });
});

describe("mailFilterAdmits", () => {
  const mail = { from_email: "ada@lovelace.org", from_name: "Ada Lovelace", thread_id: "t1", lane: "primary" };
  test("an exact address, a domain, or a word of the name or address", () => {
    expect(mailFilterAdmits({ from: "Ada@Lovelace.org" }, mail)).toBe(true);
    expect(mailFilterAdmits({ from: "bob@lovelace.org" }, mail)).toBe(false);
    expect(mailFilterAdmits({ from: "@lovelace.org" }, mail)).toBe(true);
    expect(mailFilterAdmits({ from: "@babbage.org" }, mail)).toBe(false);
    expect(mailFilterAdmits({ from: "lovelace" }, mail)).toBe(true);
    expect(mailFilterAdmits({ from: "babbage" }, mail)).toBe(false);
  });
  test("thread and lane narrow too; no narrowing admits every message", () => {
    expect(mailFilterAdmits({}, mail)).toBe(true);
    expect(mailFilterAdmits({ thread: "t1" }, mail)).toBe(true);
    expect(mailFilterAdmits({ thread: "t2" }, mail)).toBe(false);
    expect(mailFilterAdmits({ lane: "Primary" }, mail)).toBe(true);
    expect(mailFilterAdmits({ lane: "newsletters" }, mail)).toBe(false);
    expect(mailFilterAdmits({ from: "ada", lane: "newsletters" }, mail)).toBe(false);
  });
});

describe("wake refs", () => {
  test("a private run gets sender, subject and the read command; the redacted ref names nothing", () => {
    const ref = mailEventRef(parseWhiskMailEnvelope(envelope)!);
    expect(ref.title).toContain("Ada Lovelace <ada@lovelace.org>");
    expect(ref.title).toContain("The engine notes");
    expect(ref.read).toBe("whisk read 18c2f0a1b2");
    expect(REDACTED_MAIL_REF.title).not.toMatch(/Ada|lovelace|engine/i);
  });
});
