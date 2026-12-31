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
//
// Every verb can be run again as it was: it changes only what is still missing,
// and goes on from the file it saved. After a change it says what production has,
// as read back, or that it cannot be told.
//
// Convex cannot write a setting only if it still has a certain value. So one
// verb that writes runs at a time on a machine (LOCK), and each reads what it
// judged by once more right before it writes, and after. `--hold <command>`
// runs that command under the same lock.
import { spawn } from "node:child_process";
import { createHash, createHmac, createPrivateKey, createSign, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { keyServiceFile, KEY_SERVICE_SETTINGS } from "./key-service-file.mjs";
import { privateFile } from "./prod-call.mjs";

const DAY = 86_400_000;
const DAYS_IN_USE = 7; // the key service, before the key it replaces goes
const DAYS_EMPTY = 1; // the old key set, before its private half goes
const MINUTES_TO_FINISH = 35; // an action goes on for up to 30 with the settings it began with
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
const rsaKey = (pem) => createPrivateKey({ key: Buffer.from(pem.replace(/-----[A-Z ]+-----|\s/g, ""), "base64"), format: "der", type: "pkcs8" });
const rsa = (pem) => rsaKey(pem).asymmetricKeyType === "rsa";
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

const EVERY_MS = 5_000, SAME_READS = 24; // 2 minutes of the same answer, before a change that had no answer is judged
const LOCK = join(homedir(), ".codecast", "key-move.lock");

const stop = (why) => {
  console.error(`key-move: ${why}`);
  process.exit(2);
};
const print = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);
const told = (name, value) => `${name}, ${value.length} characters, fingerprint ${print(value)}`;

/** A new file of one's own, on the disk when this returns. */
function writeNew(file, text) {
  const fd = openSync(file, "wx", 0o600);
  writeSync(fd, text);
  fsyncSync(fd);
  closeSync(fd);
}
let mine; // what this command wrote into the lock
const held = () => {
  try {
    return readFileSync(LOCK, "utf-8");
  } catch {}
};
/** Takes the machine's one lock until this command ends, or refuses at once and says who has it. */
function hold(what) {
  mkdirSync(dirname(LOCK), { recursive: true });
  const text = JSON.stringify({ pid: process.pid, what, decision: process.env.CODECAST_PROD_YES ?? "", at: new Date().toISOString() });
  try {
    writeNew(LOCK, text);
  } catch (error) {
    if (error.code !== "EEXIST") stop(`its lock ${LOCK} cannot be made (${error.code}). Nothing was changed`);
    let by;
    try {
      by = JSON.parse(held());
    } catch {}
    if (!by) stop(`the lock ${LOCK} is held by one that left no name. Nothing was changed. If no key-move runs on this machine, check with \`${asked("state")}\`, then delete that file`);
    const who = `${by.what} (pid ${by.pid}, ${by.decision}, since ${by.at})`;
    let runs = true;
    try {
      process.kill(by.pid, 0);
    } catch (gone) {
      runs = gone.code !== "ESRCH";
    }
    stop(runs ? `held by ${who}: one at a time on a machine. Nothing was changed` : `held by ${who}, which no longer runs, so its change may be half way. Nothing was changed. Check with \`${asked("state")}\`, then delete ${LOCK}`);
  }
  mine = text;
  process.on("exit", () => held() === mine && unlinkSync(LOCK));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {
    console.error(`key-move: stopped by ${signal}. Whether a change went through cannot be told: check with \`${asked("state")}\``);
    process.exit(143);
  });
}
const asked = (what) => `CODECAST_PROD_RUN=vault-key-move CODECAST_PROD_YES=${process.env.CODECAST_PROD_YES || "sd-N"} packages/convex/run.sh key-move ${what}`;

const args = process.argv.slice(2);
if (args[0] === "--hold") {
  hold("connectionKeyRotation:run");
  const child = spawn(args[1], args.slice(2), { stdio: "inherit" });
  process.on("exit", () => child.kill());
  process.exit(await new Promise((done) => child.on("error", () => done(127)).on("exit", (code) => done(code ?? 1))));
}
const local = args[0] === "--local" && !!args.shift();
const [verb, ...rest] = args;
const { CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey } = process.env;
if (!local && (!url || !adminKey)) stop("no server or key to call with");

/** The answer, or `why` there is none. `refused`: the server said no, so nothing came of it. */
async function send(path, body, timeout = 150_000) {
  const res = await fetch(`${url.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: `Convex ${adminKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  }).catch(() => null);
  // The server's own message can quote what it was sent, so only the status is shown.
  return res?.ok ? { res } : { why: res ? `HTTP ${res.status}` : "no answer", refused: !!res && res.status >= 400 && res.status < 500 && res.status !== 408 };
}
async function ask(kind, path, args = {}, timeout) {
  const { res, why } = await send(`/api/${kind}`, { path, args, format: "json" }, timeout);
  if (!res) return { why };
  const body = await res.json().catch(() => null);
  return body?.status === "success" ? { value: body.value } : { why: "it failed there" };
}
/** For what is read before a change. */
async function call(kind, path, args) {
  const { value, why } = await ask(kind, path, args);
  if (why) stop(`production did not answer ${path} (${why}). This command changed nothing`);
  return value;
}

const SETTINGS = "_system/cli/queryEnvironmentVariables";
const byName = (rows) => Object.fromEntries(rows.map((r) => [r.name, { value: r.value, at: r._creationTime, days: (Date.now() - r._creationTime) / DAY }]));
/** Production's settings: each value, and when it was last written. */
const settings = async () => byName(await call("query", SETTINGS));

const value = (now, name) => now[name]?.value ?? null;
async function read() {
  const { value: rows } = await ask("query", SETTINGS, {}, 20_000);
  return Array.isArray(rows) ? byName(rows) : null;
}
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
/** The settings, asked for three times, or null. */
async function look() {
  for (const ms of [0, 1000, 3000]) {
    await wait(ms);
    const now = await read();
    if (now) return now;
  }
  return null;
}

let outstanding = false; // a change had no answer and was not seen to arrive
const late = () => (outstanding ? `. The change had no answer and can still land, on top of a later one too. Before any other change, check with \`${asked("state")}\`` : "");
/**
 * Sends the change (null removes) and reads what production has then: `now` is null when that cannot be told. A change
 * without an answer may still arrive, so what is there is believed only once it has been the same for 2 minutes.
 */
async function write(changes) {
  if (held() !== mine) stop(`its lock is gone from ${LOCK}, so another may run beside it. This change was not sent`);
  const names = Object.keys(changes);
  const { why, refused } = await send("/api/update_environment_variables", { changes: names.map((name) => ({ name, value: changes[name] })) });
  if (!why || refused) return { now: await look(), why };
  outstanding = true;
  console.error(`key-move: the change had no answer (${why}). Reading until production has said the same for 2 minutes`);
  let last, same = 0, blind = 0;
  for (let i = 0; i < SAME_READS * 5 && blind < SAME_READS; i++) {
    const now = await read();
    blind = now ? 0 : blind + 1;
    if (now && names.every((name) => value(now, name) === changes[name])) {
      outstanding = false;
      return { now, why };
    }
    const has = now && JSON.stringify(names.map((name) => value(now, name)));
    same = has && has === last ? same + 1 : 0;
    last = has;
    if (same >= SAME_READS) return { now, why };
    await wait(EVERY_MS);
  }
  return { now: null, why };
}
/** Refuses unless all of these are as they were when this command judged them. */
async function untouched(then, names) {
  const now = await look();
  if (!now) stop("production did not answer when asked once more. This command changed nothing");
  const other = names.filter((name) => value(now, name) !== value(then, name));
  if (other.length) stop(`${other.join(" and ")} was changed by somebody else in the meantime. This command changed nothing. Production now has: ${other.map((name) => shown(now, name)).join("; ")}`);
}
const AGAIN = "Running the same command again is safe: it changes only what is still missing";
/** Changes these settings and no other, judged by `then`, and goes on only when production is seen to have every one. `by`: what else the judgement rests on. */
async function change(then, changes, by = []) {
  const names = Object.keys(changes);
  await untouched(then, [...new Set([...names, ...by])]);
  const { now, why } = await write(changes);
  if (!now) stop(`It cannot be told whether production has the change of ${names.join(", ")}: it did not answer when asked${late()}. ${AGAIN}`);
  if (names.some((name) => value(now, name) !== changes[name])) stop(`the change is not there${why ? ` (${why})` : ""}. Production now has: ${names.map((name) => shown(now, name)).join("; ")}${late()}. ${AGAIN}`);
  const other = by.filter((name) => !(name in changes) && value(now, name) !== value(then, name));
  if (other.length) stop(`the change is there, and ${other.join(" and ")} was changed by somebody else at the same moment. Production now has: ${[...names, ...other].map((name) => shown(now, name)).join("; ")}. See at once whether these go together, and take this change back if not`);
}
const isOn = (now, name) => now[name]?.value === SWITCHES[name].on;
const stands = (now, name) => !!now[name] && !(name === "JWKS" && now[name].value === NO_KEYS);
/** What a setting is, without its value. */
const shown = (now, name) => (!now[name] ? `${name}: not set` : name in SWITCHES ? `${name}: ${isOn(now, name) ? "on" : "set to something else"}` : stands(now, name) ? told(name, now[name].value) : `${name}: empty`);

/** Refuses unless the key service answers from production with every key named. */
async function works(...names) {
  const got = await call("action", "connectionKeyRotation:keyServiceCheck");
  const not = names.filter((n) => !got?.checked?.includes(n));
  if (!got?.ok || not.length) stop(`the key service does not answer for ${not.join(", ") || names.join(", ")}: ${got?.reason ?? "not set up"}`);
}
/** Refuses to go back to the App's old key unless GitHub itself says it takes it, as this App's. No answer is a no. */
async function githubTakes(key, id) {
  let why = "no App id is set";
  if (id) {
    const now = Math.floor(Date.now() / 1000), part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const input = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: id })}`;
    try {
      const signature = createSign("RSA-SHA256").update(input).sign(rsaKey(Buffer.from(key, "base64").toString("utf-8")), "base64url");
      const res = await fetch("https://api.github.com/app", { redirect: "error", headers: { Authorization: `Bearer ${input}.${signature}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "key-move" }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
      const said = res?.ok ? await res.json().catch(() => null) : null;
      if (said && String(said.id) === id) return;
      why = !res ? "no answer" : res.ok ? "it is another App's" : `HTTP ${res.status}`;
    } catch {
      why = "it does not sign";
    }
  }
  stop(`GitHub does not say that it still takes the old App key (${why}). This command changed nothing`);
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
/** Refuses until every action that began before the setting was last changed has ended. Production keeps the time itself. */
async function finished(name) {
  const minDate = Date.now() - MINUTES_TO_FINISH * 60_000;
  for (let cursor = null, i = 0; i < 200; i++) {
    const got = await call("query", "_system/frontend/paginatedDeploymentEvents", { filters: { minDate }, paginationOpts: { numItems: 100, cursor } });
    const last = got.page.find((e) => e.metadata?.variable_name === name);
    if (last) stop(`${name} was changed ${Math.floor((Date.now() - last._creationTime) / 60_000)} minutes ago, and ${MINUTES_TO_FINISH} are needed: what still runs may store a value under the key service. This command changed nothing`);
    if (got.isDone) return;
    cursor = got.continueCursor;
  }
  stop(`when ${name} was last changed cannot be told. This command changed nothing`);
}
/** Refuses while a stored value opens under no key: the key it needs may be the one about to go. */
function allOpen(got) {
  const at = (kind) => Object.entries(got.places ?? {}).filter(([, c]) => c[kind]).map(([place, c]) => `${place} ${c[kind]}`);
  if (got.unreadable !== 0) stop(`${got.unreadable ?? "an unknown number of"} stored values open under no key${at("unreadable").length ? ` (${at("unreadable").join(", ")})` : ""}. No key goes before each of them opens or is deleted`);
}

// ── What is taken away ───────────────────────────────────────────────────────

/** The record that the mail key put in place of the one in `file` was proven in production. That it exists is what counts. */
const provenBy = (file) => `${file}.proven`;
function newFile(file) {
  if (!isAbsolute(file ?? "")) stop("name the file to save to by its full path");
  if (existsSync(file)) stop("the file to save to is there already: name a new one");
  if (existsSync(provenBy(file))) stop("a record of another replacement is beside the file to save to: name a new one");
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
  writeNew(newFile(file), text);
  if (privateFile(file, 65_536, stop) !== text) stop("the saved file does not read back. Nothing was changed");
  for (const [name, value] of Object.entries(values)) console.log(`saved ${told(name, value)}`);
}
function savedIn(file, setting, not = (why) => stop(why ?? `the file holds no saved ${setting}`)) {
  let kept;
  try {
    kept = JSON.parse(privateFile(file, 65_536, not));
  } catch {}
  if (kept?.setting !== setting || typeof kept.values?.[setting] !== "string") not();
  return kept;
}
/** What this command saved there when it was run before, or null for a new file. */
function savedBefore(file, setting) {
  if (!isAbsolute(file ?? "") || !existsSync(file)) {
    newFile(file);
    return null;
  }
  return savedIn(file, setting, () => stop("the file to save to is there already, and is not this command's own: name a new one"));
}
function ours(kept) {
  const sealed = Buffer.from(seal(kept)), theirs = Buffer.from(String(kept.seal));
  if (sealed.length !== theirs.length || !timingSafeEqual(sealed, theirs)) stop("the file is not what this run saved from this production, or Convex's admin key was replaced since");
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
/** Whether Resend says it knows this key, whatever the key may do. */
async function alive(key) {
  const res = await resend(key, "/domains/00000000-0000-0000-0000-000000000000");
  const name = (await res?.json().catch(() => null))?.name;
  return (res?.status === 401 && name === "restricted_api_key") || (res?.status === 404 && name === "not_found");
}
/**
 * Ends a replacement whose last check failed. The old key goes back only if this command wrote the new one, production
 * still has exactly that, it was never proven there, and the old one still works. Otherwise nothing is touched.
 */
async function putBack(why, old, key, file, wrote) {
  const restore = `Put the old one back with: ${asked(`restore ${MAIL} '${file}'`)}`;
  const not = existsSync(provenBy(file)) ? "it was proven in production before, so the old one is not put back by itself"
    : !wrote ? "this command did not write it, so nothing was put back"
    : !(await alive(old)) ? "Resend does not say that the old key still works, so it was not put back" : "";
  const then = await look();
  if (!then) stop(`${why}. It cannot be told which mail key production now has. ${restore}`);
  if (value(then, MAIL) !== key) stop(`${why}. Production now has another mail key than this command judged, and nothing was put back: ${shown(then, MAIL)}`);
  if (not) stop(`${why}. Production still has the new mail key, ${told(MAIL, key)}: ${not}. Run the same command again to check it once more. ${restore}`);
  const { now, why: failed } = await write({ [MAIL]: old });
  const has = now && value(now, MAIL);
  if (has === old) stop(`${why}. The old mail key was put back. Production now has ${told(MAIL, old)}`);
  if (!now) stop(`${why}. It cannot be told which mail key production now has. ${restore}${late()}`);
  if (has === key) stop(`${why}. Production now has the new mail key, ${told(MAIL, key)}: the old one did not go back${failed ? ` (${failed})` : ""}. ${restore}${late()}`);
  stop(`${why}. Production now has another mail key, from somebody else: ${shown(now, MAIL)}${late()}`);
}

// ── The verbs ────────────────────────────────────────────────────────────────

/** Refuses to take an old key away until what replaces it has been in use and nothing needs the old one. */
async function mayGo(now, name) {
  const { by } = OLD_KEYS[name];
  if (!isOn(now, by)) stop(`${by} is not on, so ${name} is still in use`);
  if (now[by].days < DAYS_IN_USE) stop(`${by} has been on for ${now[by].days.toFixed(1)} days, and ${DAYS_IN_USE} are needed`);
  if (name === "JWT_PRIVATE_KEY" && (now.JWKS?.value !== NO_KEYS || now.JWKS.days < DAYS_EMPTY)) stop(`JWKS has to be retired for ${DAYS_EMPTY} day first`);
  await works(SWITCHES[by].proves);
  const got = await stored();
  allOpen(got);
  if (name === "CONNECTION_SECRETS_KEY") {
    if (!now.VAULT_RECOVERY_PUBLIC_KEY) stop("no recovery key is set");
    if (got.target !== "kms" || got.safe_to_remove !== true) stop(`the check does not say safe_to_remove (${got.needs_older} still need the old key, ${got.unreadable} open under none)`);
  }
}

const VERBS = {
  state: [0, async () => {
    const now = await settings();
    for (const name of [...Object.keys(SWITCHES), ...KEY_SERVICE_SETTINGS, ...Object.entries(OLD_KEYS).flatMap(([n, o]) => [n, ...(o.with ?? [])]), MAIL]) {
      console.log(`${shown(now, name)}${now[name] ? `, since ${now[name].days.toFixed(1)} days` : ""}`);
    }
  }],
  send: [1, async (file) => {
    const given = keyServiceFile(file, stop);
    const written = statSync(file).mtimeMs;
    return async () => {
      const now = await settings();
      for (const name of KEY_SERVICE_SETTINGS) if (/_ARN$|_JWKS$|RECOVERY/.test(name) && now[name] && now[name].value !== given[name]) stop(`${name} is set to another one. Replacing a key in use is not part of this run`);
      const changed = Object.fromEntries(Object.entries(given).filter(([name, value]) => now[name]?.value !== value));
      if (!Object.keys(changed).length) return console.log("all of it is set already");
      const newer = Object.keys(changed).filter((name) => now[name] && now[name].at > written);
      if (newer.length) stop(`the file is older than what production was last given for ${newer.join(" and ")}. This command changed nothing`);
      await change(now, changed, KEY_SERVICE_SETTINGS);
      for (const [name, value] of Object.entries(changed)) console.log(`set ${told(name, value)}`);
    };
  }],
  unsend: [0, async () => {
    const now = await settings();
    for (const name of Object.keys(SWITCHES)) if (SWITCHES[name].on === "kms" && now[name]) stop(`${name} is on: take it back first`);
    // Before the look at what is stored: what is written during it may not be seen.
    await finished("VAULT_KEY_SOURCE");
    const got = await stored();
    allOpen(got);
    const busy = Object.values(got.places ?? {}).reduce((n, c) => n + (c.changed ?? 0), 0);
    if (busy) stop(`${busy} stored ${busy === 1 ? "value was" : "values were"} being written during the check: try again in half an hour`);
    if (got.needs_older !== 0) stop(`${got.needs_older} stored values are still under the key service: call connectionKeyRotation:run first`);
    // SIGN_IN_JWKS is public, and tokens signed by its key may still be out.
    const gone = KEY_SERVICE_SETTINGS.filter((n) => n !== "SIGN_IN_JWKS" && now[n]);
    if (gone.length) await change(now, Object.fromEntries(gone.map((n) => [n, null])), Object.keys(SWITCHES));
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
      await change(now, { [name]: SWITCHES[name].on }, [...KEY_SERVICE_SETTINGS, "JWKS"]);
      console.log(`${name} is on`);
    };
  }],
  back: [1, async (name) => {
    if (!Object.hasOwn(SWITCHES, name)) stop("that is no switch of this run");
    return async () => {
      const now = await settings();
      const gone = now[name] ? SWITCHES[name].old.filter((n) => !stands(now, n)) : [];
      if (gone.length) stop(`${gone.join(" and ")} has been retired, and nothing works without it: restore it first`);
      const app = name === "GITHUB_APP_KEY_SOURCE" && !!now[name];
      if (app) await githubTakes(now.GITHUB_APP_PRIVATE_KEY.value, now.GITHUB_APP_ID?.value);
      if (now[name]) await change(now, { [name]: null }, [...SWITCHES[name].old, ...(app ? ["GITHUB_APP_ID"] : [])]);
      console.log(`${name} is off${name === "VAULT_KEY_SOURCE" ? ". Now call connectionKeyRotation:run with {\"dry\":false}" : ""}`);
    };
  }],
  replace: [3, async (name, file, to) => {
    if (name !== MAIL) stop("only the mail key is replaced here");
    const key = privateFile(file, 512, stop).trim();
    if (!mailKeyLike(key)) stop("the file does not hold a Resend key alone");
    const kept = savedBefore(to, MAIL);
    if (kept && kept.replaced_by !== print(key)) stop("the file to save to is there already, from another new key: name a new one");
    return async () => {
      if (kept) ours(kept);
      const then = await settings();
      const has = value(then, MAIL);
      if (!has) stop(`${MAIL} is not set`);
      if (has === key && !kept) stop("that key is set already");
      const old = kept?.values[MAIL] ?? has;
      if (has !== key && has !== old) stop(`${MAIL} has been set since the file was saved. Nothing was changed`);
      if (has !== key) {
        await onlySends(key);
        if (!kept) save(to, MAIL, { [MAIL]: old }, print(key));
        await untouched(then, [MAIL]);
        const { now, why } = await write({ [MAIL]: key });
        if (!now) stop(`production did not answer when asked which mail key it has. It cannot be told which mail key production now has. Put the old one back with: ${asked(`restore ${MAIL} '${to}'`)}${late()}`);
        const got = value(now, MAIL);
        if (got === old) stop(`the new key is not there${why ? ` (${why})` : ""}. Production still has the old mail key, ${told(MAIL, old)}${late()}. ${AGAIN}`);
        if (got !== key) stop(`Production now has another mail key, from somebody else: ${shown(now, MAIL)}${late()}`);
        console.log(`set ${told(MAIL, key)}`);
      }
      const { value: said, why } = await ask("action", "mailKey:kind");
      if (said?.kind !== "sending") await putBack(`production's own check of the new key ${why ? `gave no answer (${why})` : `says ${said?.kind}`}`, old, key, to, has !== key);
      try {
        if (!existsSync(provenBy(to))) writeNew(provenBy(to), `${JSON.stringify({ setting: MAIL, proven: print(key), at: new Date().toISOString() })}\n`);
      } catch {
        stop(`production's own check says sending, and that could not be recorded in ${provenBy(to)}. The new key is in use: make that file yourself before the old key is deleted`);
      }
      console.log("production's own check: sending");
    };
  }],
  retire: [2, async (name, to) => {
    if (!Object.hasOwn(OLD_KEYS, name)) stop("that is no old key of this run");
    const kept = savedBefore(to, name);
    return async () => {
      const { by, leaves = null, with: more = [] } = OLD_KEYS[name];
      const names = [name, ...more];
      if (kept) ours(kept);
      const now = await settings();
      if (kept) {
        const newer = names.find((n) => stands(now, n) && now[n].value !== kept.values[n]);
        if (newer) stop(`${newer} has been set since the file was saved. Nothing was changed`);
      }
      const left = names.filter((n) => stands(now, n));
      if (kept && !left.length) return console.log(`${names.map((n) => shown(now, n)).join(", ")}. It was retired already, and the file holds it`);
      if (!stands(now, name)) stop(`${name} is not set, or retired already`);
      await mayGo(now, name);
      if (!kept) save(to, name, Object.fromEntries(left.map((n) => [n, now[n].value])));
      await change(now, Object.fromEntries(left.map((n) => [n, leaves])), [...names, by, "JWKS", ...KEY_SERVICE_SETTINGS]);
      console.log(`${leaves === null ? "removed" : "emptied"} ${left.join(", ")}`);
    };
  }],
  restore: [2, async (name, file) => {
    if (name !== MAIL && !Object.hasOwn(OLD_KEYS, name)) stop("that is no key this run takes away");
    const kept = savedIn(file, name);
    return async () => {
      ours(kept);
      let like = false;
      try {
        like = name === MAIL ? mailKeyLike(kept.values[name]) : OLD_KEYS[name].like(kept.values[name]);
      } catch {}
      if (!like) stop(`what was saved does not look like ${name}`);
      const now = await settings();
      const missing = Object.entries(kept.values).filter(([n, value]) => now[n]?.value !== value);
      if (!missing.length) return console.log(`production has it already: ${Object.keys(kept.values).map((n) => shown(now, n)).join("; ")}`);
      // Never over something newer.
      const newer = missing.find(([n]) => (name === MAIL ? now[n] && print(now[n].value) !== kept.replaced_by : stands(now, n)));
      if (newer) stop(`${newer[0]} has been set since. Nothing was changed`);
      if (name === MAIL) {
        if (!(await alive(kept.values[MAIL]))) stop("Resend does not say that the saved key still works. Nothing was changed");
        // What it takes the place of is kept too.
        const beside = `${file}.replaced`;
        if (now[MAIL] && !existsSync(beside)) save(beside, MAIL, { [MAIL]: now[MAIL].value });
        else if (now[MAIL] && savedIn(beside, MAIL).values[MAIL] !== now[MAIL].value) stop(`${beside} holds another key: move it away first`);
      }
      if (name === "GITHUB_APP_PRIVATE_KEY") await githubTakes(kept.values[name], now.GITHUB_APP_ID?.value);
      await change(now, Object.fromEntries(missing), [...Object.keys(kept.values), "GITHUB_APP_ID"]);
      for (const [n, value] of missing) console.log(`restored ${told(n, value)}`);
    };
  }],
};

const [takes, does] = Object.hasOwn(VERBS, verb ?? "") ? VERBS[verb] : stop("see the top of this file for what it does");
if (rest.length !== takes) stop(`${verb} takes ${takes} more`);
// A verb with something to check here first hands back the rest of its work.
const go = takes ? await does(...rest) : does;
if (!local) {
  if (verb !== "state") hold([verb, ...(verb === "send" ? [] : rest.slice(0, 1))].join(" "));
  await go();
}
