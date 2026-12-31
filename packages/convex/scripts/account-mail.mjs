// The calls run.sh makes for its named run `account-mail`: two approved mails, known by their sums, and nothing else. The
// text and the test list come from files and go to the server in the request body.
//
//   node scripts/account-mail.mjs log  <function> <mail file> <test list file> <options>    what the access log keeps
//   node scripts/account-mail.mjs call <function> <mail file> <test list file> <options>
//
// The mail file is JSON with subject, body and sum. The options are JSON: count takes vault_owner, test user_id, send
// scope, groups, approved_number and per_day, sendNamed user_ids and approved_number, resume per_day (the first send alone), status
// and stop nothing. The mail file says which of the two sends a call is about.
import { createHash, randomUUID } from "node:crypto";
import { call, privateFile } from "./prod-call.mjs";

const APPROVED = {
  send: "a40df7aeb4d93eb89765fe90af95fbda074d5fd748db258aefaef94db01796f9",
  named: "d9307c675356a8540ef15302a71033a83f4f92ebfcefc13cdc97cf3c620fadc9",
};
const CALLS = {
  "accountNotice:count": { kind: "action", only: "send", list: true, options: ["vault_owner"] },
  "accountNotice:vaultUse": { kind: "action", list: true, options: ["vault_owner"] },
  "accountNotice:test": { kind: "action", text: true, list: true, options: ["user_id"] },
  "accountNotice:send": { kind: "action", only: "send", text: true, list: true, options: ["scope", "groups", "approved_number", "per_day"] },
  "accountNotice:sendNamed": { kind: "mutation", only: "named", text: true, options: ["user_ids", "approved_number"] },
  "accountNotice:resume": { kind: "mutation", which: true, text: true, options: ["per_day"] },
  "accountNotice:status": { kind: "query", which: true, options: [] },
  "accountNotice:stop": { kind: "mutation", which: true, options: [] },
};

const stop = (why) => {
  console.error(`account-mail: ${why}`);
  process.exit(2);
};
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const json = (text, what) => {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  return stop(`${what} is no JSON object`);
};

const [mode, fn, mailFile, listFile, given, ...more] = process.argv.slice(2);
if (!["log", "call"].includes(mode) || !Object.hasOwn(CALLS, fn ?? "") || given === undefined || more.length) stop("see the top of this file for how to call it");
const { kind, only, which, text, list, options: allowed } = CALLS[fn];
const options = json(given, "the options");
if (Object.keys(options).some((name) => !allowed.includes(name))) stop(`the options of this call are: ${allowed.join(", ") || "none"}`);

const { subject, body, sum } = json(privateFile(mailFile, 10_000, stop), "the mail file");
const mail = Object.keys(APPROVED).find((name) => APPROVED[name] === sum);
if (!mail || sha256(`${subject}\n\n${body}`) !== sum) stop("the mail is no approved one");
if (only && mail !== only) stop("this call is for the other mail");
if (mail === "named" && "per_day" in options) stop("the mail to named accounts has no daily limit");
const test_list = privateFile(listFile, 10_000, stop);

if (mode === "log") {
  // Two calls alike each get a value of their own, or the log's repeat window would drop the second one.
  console.log(JSON.stringify({ sum, ...options, run: randomUUID() }));
} else {
  const args = { ...options, ...(which && { kind: mail }), ...(text && { subject, body, sum }), ...(list && { test_list, test_list_sum: sha256(test_list) }) };
  const value = await call(kind, fn, args, {
    stop,
    unread: "no answer that could be read; the call may have gone through, so read accountNotice:status before anything else",
    wait_ms: 600_000,
    // The functions' own refusals name counts and sums. A line that holds an address or the text stays hidden.
    why: (message) => {
      const line = message.match(/^Uncaught Error: (.{1,200})$/m)?.[1];
      return line && !line.includes("@") && !line.includes(subject) ? `: ${line}` : "";
    },
  });
  console.log(JSON.stringify(value));
}
