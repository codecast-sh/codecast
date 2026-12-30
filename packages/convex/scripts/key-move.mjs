// The settings run.sh's named run `vault-key-move` may change in production,
// and what has to be true first (docs/architecture/vault.md "Moving to the key
// service"). Nothing outside these lists can be set, read out or removed.
//
//   state                                  what is set: ages, lengths, fingerprints
//   send <file>                            the setup script's file; undo: unsend
//   switch <name> / back <name>            one of SWITCHES, on and off
//   replace RESEND_API_KEY <file> <save>   the mail key, from a file that holds it alone
//   retire <name> <save>                   one of OLD_KEYS; undo: restore
//   restore <name> <save>                  put back what replace or retire saved there
//
// A value comes from a file and goes to a file, both mode 600. It is never in
// an argument or printed: only names, lengths and fingerprints are. What is
// taken away is saved, and read back, before production changes. With --local
// it stops after what can be checked without production's key.
import { createHash, createHmac, createPrivateKey, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, realpathSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { keyServiceFile, KEY_SERVICE_SETTINGS } from "./key-service-file.mjs";
import { privateFile } from "./prod-call.mjs";

const DAY = 86_400_000;
const DAYS_IN_USE = 7; // the key service, before the key it replaces goes
const DAYS_EMPTY = 1; // the old key set, before its private half goes
const DAYS_TO_COME_BACK = 14; // since the settings were sent, before old refresh tokens are refused
const NO_KEYS = '{"keys":[]}';

// `proves`: what keyServiceCheck has to name. `old`: what the way back needs, so it is refused once that is gone.
const SWITCHES = {
  VAULT_KEY_SOURCE: { on: "kms", proves: "vault", old: ["CONNECTION_SECRETS_KEY"] },
  SIGN_IN_KEY_SOURCE: { on: "kms", proves: "sign-in", old: ["JWT_PRIVATE_KEY", "JWKS"] },
  GITHUB_APP_KEY_SOURCE: { on: "kms", proves: "github-app", old: ["GITHUB_APP_PRIVATE_KEY"] },
  SIGN_IN_OLD_REFRESH_TOKENS: { on: "refuse", old: [] },
};
// The sign-in library keeps its key on one line, with spaces for line ends.
const rsa = (pem) => createPrivateKey({ key: Buffer.from(pem.replace(/-----[A-Z ]+-----|\s/g, ""), "base64"), format: "der", type: "pkcs8" }).asymmetricKeyType === "rsa";
// `like`: whether a saved value can be what it says. `with`: what goes with it. `leaves`: what stands there afterwards.
const OLD_KEYS = {
  CONNECTION_SECRETS_KEY: { by: "VAULT_KEY_SOURCE", with: ["CONNECTION_SECRETS_KEY_PREVIOUS"], like: (v) => v.length >= 32 },
  JWKS: { by: "SIGN_IN_KEY_SOURCE", leaves: NO_KEYS, like: (v) => JSON.parse(v).keys.length > 0 },
  JWT_PRIVATE_KEY: { by: "SIGN_IN_KEY_SOURCE", like: rsa },
  GITHUB_APP_PRIVATE_KEY: { by: "GITHUB_APP_KEY_SOURCE", like: (v) => rsa(Buffer.from(v, "base64").toString("utf-8")) },
};
const MAIL = "RESEND_API_KEY";
const mailKeyLike = (v) => /^re_[A-Za-z0-9_]{16,200}$/.test(v);
const MAIL_FROM = "Codecast <support@codecast.sh>"; // EMAIL_FROM in convex/emails/send.ts

const stop = (why) => {
  console.error(`key-move: ${why}`);
  process.exit(2);
};
const print = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);
const told = (name, value) => `${name}, ${value.length} characters, fingerprint ${print(value)}`;

const args = process.argv.slice(2);
const local = args[0] === "--local" && !!args.shift();
const [verb, ...rest] = args;
const { CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey } = process.env;
if (!local && (!url || !adminKey)) stop("no server or key to call with");

async function post(path, body) {
  const res = await fetch(`${url.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: `Convex ${adminKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(150_000),
  }).catch(() => null);
  // The server's own message can quote what it was sent, so only the status is shown.
  if (!res?.ok) stop(`production did not take the call (${res ? `HTTP ${res.status}` : "no answer"})${res && res.status < 500 ? "" : ". A change may have gone through: run \`state\`"}`);
  return res;
}
async function call(kind, path, args = {}) {
  const body = await (await post(`/api/${kind}`, { path, args, format: "json" })).json().catch(() => null);
  if (body?.status !== "success") stop(`${path} failed in production`);
  return body.value;
}

/** Production's settings: each value, and when it was last written. */
async function settings() {
  const rows = await call("query", "_system/cli/queryEnvironmentVariables");
  return Object.fromEntries(rows.map((r) => [r.name, { value: r.value, days: (Date.now() - r._creationTime) / DAY }]));
}
/** Writes and reads back; null removes. */
async function change(changes) {
  await post("/api/update_environment_variables", { changes: Object.entries(changes).map(([name, value]) => ({ name, value })) });
  const now = await settings();
  for (const [name, value] of Object.entries(changes)) if ((now[name]?.value ?? null) !== value) stop(`${name} is not as it was just written: run \`state\``);
}
const isOn = (now, name) => now[name]?.value === SWITCHES[name].on;
const stands = (now, name) => !!now[name] && !(name === "JWKS" && now[name].value === NO_KEYS);

/** Refuses unless the key service answers from production with every key named. */
async function works(...names) {
  const got = await call("action", "connectionKeyRotation:keyServiceCheck");
  const not = names.filter((n) => !got?.checked?.includes(n));
  if (!got?.ok || not.length) stop(`the key service does not answer for ${not.join(", ") || names.join(", ")}: ${got?.reason ?? "not set up"}`);
}
/** Where every stored value is, however many calls it takes. */
async function stored() {
  let got = {};
  for (let i = 0; i < 200; i++) {
    got = await call("action", "connectionKeyRotation:check", got.next ? { resume: got.next } : {});
    if (got.done) return got;
  }
  stop("the check of what is stored did not finish");
}

// ── What is taken away ───────────────────────────────────────────────────────

function newFile(file) {
  if (!isAbsolute(file ?? "")) stop("name the file to save to by its full path");
  if (existsSync(file)) stop("the file to save to is there already: name a new one");
  let dir;
  try {
    dir = realpathSync(dirname(file));
  } catch {
    stop("the folder to save in is not there");
  }
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) stop("the file to save to is inside a checkout, where a commit could publish it");
    if (d === dirname(d)) return file;
  }
}
// Signed with production's own key, so `restore` puts back only what this script took from there.
const seal = ({ setting, values, at, replaced_by }) => createHmac("sha256", adminKey).update(JSON.stringify(["key-move", setting, values, at, replaced_by ?? null])).digest("hex");
function save(file, setting, values, replaced_by) {
  const kept = { setting, values, at: new Date().toISOString(), ...(replaced_by ? { replaced_by } : {}) };
  const text = `${JSON.stringify({ ...kept, seal: seal(kept) })}\n`;
  const fd = openSync(newFile(file), "wx", 0o600);
  writeSync(fd, text);
  fsyncSync(fd);
  closeSync(fd);
  if (privateFile(file, 65_536, stop) !== text) stop("the saved file does not read back. Nothing was changed");
  for (const [name, value] of Object.entries(values)) console.log(`saved ${told(name, value)}`);
}
function savedIn(file, setting) {
  let kept;
  try {
    kept = JSON.parse(privateFile(file, 65_536, stop));
  } catch {}
  if (kept?.setting !== setting || typeof kept.values?.[setting] !== "string") stop(`the file holds no saved ${setting}`);
  return kept;
}

// ── The mail key ─────────────────────────────────────────────────────────────

const resend = (key, path, init) => fetch(`https://api.resend.com${path}`, { ...init, redirect: "error", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
/** Refuses a key that can do more than send, and one that cannot send codecast's mail. */
async function onlySends(key) {
  // The same question as convex/mailKey.ts: a domain nobody has, which lists nothing.
  const asked = await resend(key, "/domains/00000000-0000-0000-0000-000000000000");
  if (asked?.status !== 401 || (await asked.json().catch(() => null))?.name !== "restricted_api_key") stop("Resend does not say that the new key may only send. Nothing was changed");
  // Resend's own address for this: the mail reaches nobody.
  const sent = await resend(key, "/emails", { method: "POST", body: JSON.stringify({ from: MAIL_FROM, to: "delivered@resend.dev", subject: "Mail key check", text: "The new mail key can send." }) });
  if (!sent?.ok) stop(`the new key cannot send codecast's mail (${sent ? `HTTP ${sent.status}` : "no answer"}). Nothing was changed`);
}

// ── The verbs ────────────────────────────────────────────────────────────────

/** Refuses to take an old key away until what replaces it has been in use and nothing needs the old one. */
async function mayGo(now, name) {
  const { by } = OLD_KEYS[name];
  if (!isOn(now, by)) stop(`${by} is not on, so ${name} is still in use`);
  if (now[by].days < DAYS_IN_USE) stop(`${by} has been on for ${now[by].days.toFixed(1)} days, and ${DAYS_IN_USE} are needed`);
  await works(SWITCHES[by].proves);
  if (name === "CONNECTION_SECRETS_KEY") {
    if (!now.VAULT_RECOVERY_PUBLIC_KEY) stop("no recovery key is set");
    const got = await stored();
    if (got.target !== "kms" || got.safe_to_remove !== true) stop(`the check does not say safe_to_remove (${got.needs_older} still need the old key, ${got.unreadable} open under none)`);
  }
  if (name === "JWT_PRIVATE_KEY" && (now.JWKS?.value !== NO_KEYS || now.JWKS.days < DAYS_EMPTY)) stop(`JWKS has to be retired for ${DAYS_EMPTY} day first`);
}

const VERBS = {
  state: [0, async () => {
    const now = await settings();
    for (const name of [...Object.keys(SWITCHES), ...KEY_SERVICE_SETTINGS, ...Object.entries(OLD_KEYS).flatMap(([n, o]) => [n, ...(o.with ?? [])]), MAIL]) {
      const at = now[name];
      console.log(!at ? `${name}: not set` : `${name in SWITCHES ? `${name}: ${isOn(now, name) ? "on" : "set to something else"}` : stands(now, name) ? told(name, at.value) : `${name}: empty`}, since ${at.days.toFixed(1)} days`);
    }
  }],
  send: [1, async (file) => {
    const held = keyServiceFile(file, stop);
    return async () => {
      const now = await settings();
      for (const name of KEY_SERVICE_SETTINGS) if (/_ARN$|_JWKS$|RECOVERY/.test(name) && now[name] && now[name].value !== held[name]) stop(`${name} is set to another one. Replacing a key in use is not part of this run`);
      const changed = Object.fromEntries(Object.entries(held).filter(([name, value]) => now[name]?.value !== value));
      if (!Object.keys(changed).length) return console.log("all of it is set already");
      await change(changed);
      for (const [name, value] of Object.entries(changed)) console.log(`set ${told(name, value)}`);
    };
  }],
  unsend: [0, async () => {
    const now = await settings();
    for (const name of Object.keys(SWITCHES)) if (SWITCHES[name].on === "kms" && now[name]) stop(`${name} is on: take it back first`);
    const got = await stored();
    if (got.needs_older !== 0) stop(`${got.needs_older} stored values are still under the key service: call connectionKeyRotation:run first`);
    // SIGN_IN_JWKS is public, and tokens signed by its key may still be out.
    const gone = KEY_SERVICE_SETTINGS.filter((n) => n !== "SIGN_IN_JWKS" && now[n]);
    if (gone.length) await change(Object.fromEntries(gone.map((n) => [n, null])));
    console.log(gone.length ? `removed ${gone.join(", ")}` : "nothing of it is set");
  }],
  switch: [1, async (name) => {
    if (!Object.hasOwn(SWITCHES, name)) stop("that is no switch of this run");
    return async () => {
      const now = await settings();
      if (isOn(now, name)) return console.log(`${name} is on already, since ${now[name].days.toFixed(1)} days`);
      if (SWITCHES[name].proves) await works(SWITCHES[name].proves);
      else {
        const sent = now.SIGN_IN_KMS_KEY_ARN;
        if (!sent || sent.days < DAYS_TO_COME_BACK) stop(`the key service's settings have to stand for ${DAYS_TO_COME_BACK} days first, so that people come back and get a new token`);
        if (now.JWKS?.value !== NO_KEYS) stop("JWKS has to be retired first");
      }
      await change({ [name]: SWITCHES[name].on });
      console.log(`${name} is on`);
    };
  }],
  back: [1, async (name) => {
    if (!Object.hasOwn(SWITCHES, name)) stop("that is no switch of this run");
    return async () => {
      const now = await settings();
      const gone = SWITCHES[name].old.filter((n) => !stands(now, n));
      if (gone.length) stop(`${gone.join(" and ")} has been retired, and nothing works without it: restore it first`);
      await change({ [name]: null });
      console.log(`${name} is off${name === "VAULT_KEY_SOURCE" ? ". Now call connectionKeyRotation:run with {\"dry\":false}" : ""}`);
    };
  }],
  replace: [3, async (name, file, to) => {
    if (name !== MAIL) stop("only the mail key is replaced here");
    const key = privateFile(file, 512, stop).trim();
    if (!mailKeyLike(key)) stop("the file does not hold a Resend key alone");
    newFile(to);
    return async () => {
      const old = (await settings())[MAIL]?.value;
      if (!old) stop(`${MAIL} is not set`);
      if (old === key) stop("that key is set already");
      await onlySends(key);
      save(to, MAIL, { [MAIL]: old }, print(key));
      await change({ [MAIL]: key });
      console.log(`set ${told(MAIL, key)}`);
      const { kind } = await call("action", "mailKey:kind");
      if (kind !== "sending") stop(`production's own check of the new key says ${kind}. Undo: restore ${MAIL} <the saved file>`);
      console.log("production's own check: sending");
    };
  }],
  retire: [2, async (name, to) => {
    if (!Object.hasOwn(OLD_KEYS, name)) stop("that is no old key of this run");
    newFile(to);
    return async () => {
      const now = await settings();
      if (!stands(now, name)) stop(`${name} is not set, or retired already`);
      await mayGo(now, name);
      const { leaves = null, with: more = [] } = OLD_KEYS[name];
      const names = [name, ...more.filter((n) => now[n])];
      save(to, name, Object.fromEntries(names.map((n) => [n, now[n].value])));
      await change(Object.fromEntries(names.map((n) => [n, leaves])));
      console.log(`${leaves === null ? "removed" : "emptied"} ${names.join(", ")}`);
    };
  }],
  restore: [2, async (name, file) => {
    if (name !== MAIL && !Object.hasOwn(OLD_KEYS, name)) stop("that is no key this run takes away");
    const kept = savedIn(file, name);
    return async () => {
      const sealed = Buffer.from(seal(kept)), theirs = Buffer.from(String(kept.seal));
      if (sealed.length !== theirs.length || !timingSafeEqual(sealed, theirs)) stop("the file is not what this run saved from this production");
      let like = false;
      try {
        like = name === MAIL ? mailKeyLike(kept.values[name]) : OLD_KEYS[name].like(kept.values[name]);
      } catch {}
      if (!like) stop(`what was saved does not look like ${name}`);
      const now = await settings();
      // Never over something newer.
      if (name === MAIL ? now[MAIL] && print(now[MAIL].value) !== kept.replaced_by : stands(now, name)) stop(`${name} has been set since. Nothing was changed`);
      await change(kept.values);
      for (const [n, value] of Object.entries(kept.values)) console.log(`restored ${told(n, value)}`);
    };
  }],
};

const [takes, does] = Object.hasOwn(VERBS, verb ?? "") ? VERBS[verb] : stop("see the top of this file for what it does");
if (rest.length !== takes) stop(`${verb} takes ${takes} more`);
// A verb with something to check here first hands back the rest of its work.
if (takes === 0) {
  if (!local) await does();
} else {
  const go = await does(...rest);
  if (!local) await go();
}
