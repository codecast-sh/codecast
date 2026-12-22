import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { transformCodexToml } from "./cloud/mirror/transform.js";
import { CODEX_HOOK_APPROVAL_REL } from "./codecastOwned.js";
import { CODEX_HOOK_SCRIPTS, codecastHookTrustKeys, codexHookApproval, syncCodexHookTrust, withHookTrust, type CodexHookRow } from "./codexHookTrust.js";
import { isolateCodecastDirEachTest } from "./test-helpers/codecastDir.js";

isolateCodecastDirEachTest();

const FEED = "stable-feed-codex.sh";
const TASK = "task-context-codex.sh";
let root: string;
let asked = 0;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-hook-trust-"))); asked = 0; });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const file = (home: string, rel: string) => path.join(home, rel);
const config = (home: string) => fs.readFileSync(file(home, ".codex/config.toml"), "utf8");
const setHooks = (home: string, groups: unknown[]) => fs.writeFileSync(file(home, ".codex/hooks.json"), JSON.stringify({ hooks: { SessionStart: groups } }));
const entry = (home: string, script: string, more: object = {}) => ({ hooks: [{ type: "command", command: file(home, `.codecast/hooks/${script}`), additionalContextLimit: 0, timeout: script === FEED ? 30 : 10, ...more }] });
const CONFIG = 'model = "m"\n\n[features]\nhooks = true\n';

function machine(name: string): string {
  const home = path.join(root, name);
  fs.mkdirSync(file(home, ".codex"), { recursive: true });
  fs.mkdirSync(file(home, ".codecast/hooks"), { recursive: true });
  for (const [script, body] of Object.entries(CODEX_HOOK_SCRIPTS)) fs.writeFileSync(file(home, `.codecast/hooks/${script}`), body, { mode: 0o755 });
  setHooks(home, [entry(home, FEED), entry(home, TASK)]);
  fs.writeFileSync(file(home, ".codex/config.toml"), CONFIG);
  return home;
}

/** Codex's answer, by its own rule: the hash covers the entry (path and all), never the script. */
const list = async (home: string): Promise<CodexHookRow[]> => {
  asked++;
  const state = (Bun.TOML.parse(config(home)) as any).hooks?.state ?? {};
  const source = file(home, ".codex/hooks.json");
  return JSON.parse(fs.readFileSync(source, "utf8")).hooks.SessionStart.flatMap((group: any, g: number) => group.hooks.map((hook: any, h: number) => {
    const key = `${source}:session_start:${g}:${h}`;
    const currentHash = `sha256:${createHash("sha256").update(JSON.stringify(hook)).digest("hex")}`;
    const trusted = state[key]?.trusted_hash;
    return { key, eventName: "sessionStart", handlerType: "command", command: hook.command, async: false, matcher: null, timeoutSec: hook.timeout, statusMessage: null, additionalContextLimit: hook.additionalContextLimit ?? null, sourcePath: source, source: "user", enabled: state[key]?.enabled ?? true, currentHash, trustStatus: !trusted ? "untrusted" : trusted === currentHash ? "trusted" : "modified" };
  }));
};
const trustOf = async (home: string) => Object.fromEntries((await list(home)).map((row) => [path.basename(row.command!), row.trustStatus]));
/** What Codex writes when the person answers the review screen. */
async function approve(home: string, scripts = [FEED, TASK]): Promise<void> {
  const rows = (await list(home)).filter((row) => scripts.includes(path.basename(row.command!)));
  fs.writeFileSync(file(home, ".codex/config.toml"), withHookTrust(config(home), Object.fromEntries(rows.map((row) => [row.key, row.currentHash]))));
}
async function send(owner: string, host: string): Promise<void> {
  fs.writeFileSync(file(host, CODEX_HOOK_APPROVAL_REL), JSON.stringify(await codexHookApproval(owner, list)));
  await syncCodexHookTrust(host, list);
}
const BOTH = { [FEED]: "trusted", [TASK]: "trusted" };
const NEITHER = { [FEED]: "untrusted", [TASK]: "untrusted" };

test("a host trusts the hooks its owner approved, and only those lines are added to config.toml", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner);
  await send(owner, host);
  expect(await trustOf(host)).toEqual(BOTH);
  expect(config(host).startsWith(CONFIG)).toBe(true);
  expect(Object.keys((Bun.TOML.parse(config(host)) as any).hooks.state)).toEqual((await list(host)).map((row) => row.key));
  const before = config(host);
  await syncCodexHookTrust(host, list);
  expect(config(host)).toBe(before);
});

test("only the approved one of the two is trusted", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner, [TASK]);
  await send(owner, host);
  expect(await trustOf(host)).toEqual({ [FEED]: "untrusted", [TASK]: "trusted" });
});

test("no approval, and no word from an owner at all, writes nothing", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await syncCodexHookTrust(host, list);
  await send(owner, host);
  expect(asked).toBe(0);
  expect(config(host)).toBe(CONFIG);
});

test("an approval that no longer matches the hook on the owner's machine is not sent", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner);
  setHooks(owner, [entry(owner, FEED, { timeout: 31 }), entry(owner, TASK)]);
  await send(owner, host);
  expect(await trustOf(host)).toEqual({ [FEED]: "untrusted", [TASK]: "trusted" });
});

test("withdrawing the approval puts the host's config.toml back byte for byte; an owner who cannot say changes nothing", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner);
  await send(owner, host);
  const trusted = config(host);
  fs.writeFileSync(file(host, CODEX_HOOK_APPROVAL_REL), '{"version":1}');
  await syncCodexHookTrust(host, list);
  expect(config(host)).toBe(trusted);
  fs.writeFileSync(file(owner, ".codex/config.toml"), CONFIG);
  await send(owner, host);
  expect(config(host)).toBe(CONFIG);
});

test("trust goes when the mirror stops carrying the owner's word", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner);
  await send(owner, host);
  fs.rmSync(file(host, CODEX_HOOK_APPROVAL_REL));
  await syncCodexHookTrust(host, list);
  expect(config(host)).toBe(CONFIG);
});

test("an owner whose Codex gives no answer is reported as unknown", async () => {
  const owner = machine("owner");
  await approve(owner);
  expect(await codexHookApproval(owner, async () => null)).toEqual({ version: 1 });
});

// A folder in the file's place fails to read for every user, root included.
const unreadable = (at: string) => { fs.renameSync(at, `${at}.kept`); fs.mkdirSync(at); return () => { fs.rmdirSync(at); fs.renameSync(`${at}.kept`, at); }; };

for (const rel of [".codex/config.toml", ".codecast/codex-hook-trust.json", CODEX_HOOK_APPROVAL_REL]) {
  test(`a host that cannot read ${rel} changes nothing, and a later withdrawal still removes its trust`, async () => {
    const [owner, host] = [machine("owner"), machine("host")];
    await approve(owner);
    await send(owner, host);
    const rows = await list(host);
    const files = [".codex/config.toml", ".codecast/codex-hook-trust.json"];
    const before = files.map((at) => fs.readFileSync(file(host, at), "utf8"));
    const restore = unreadable(file(host, rel));
    await expect(syncCodexHookTrust(host, async () => rows)).rejects.toThrow("EISDIR");
    restore();
    expect(files.map((at) => fs.readFileSync(file(host, at), "utf8"))).toEqual(before);
    fs.rmSync(file(host, CODEX_HOOK_APPROVAL_REL));
    await syncCodexHookTrust(host, list);
    expect(config(host)).toBe(CONFIG);
  });
}

for (const rel of [".codex/config.toml", ".codex/hooks.json"]) {
  test(`an owner whose ${rel} cannot be read is reported as unknown, not as a withdrawal`, async () => {
    const owner = machine("owner");
    await approve(owner);
    const restore = unreadable(file(owner, rel));
    expect(await codexHookApproval(owner, list)).toEqual({ version: 1 });
    restore();
    expect(Object.keys((await codexHookApproval(owner, list))!.approved!)).toEqual([FEED, TASK]);
  });
}

test("what a person wrote after our entry stays when the entry goes", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner);
  await send(owner, host);
  const theirs = "# keep: my note\n[b]\ny = 1\n";
  fs.appendFileSync(file(host, ".codex/config.toml"), theirs);
  fs.rmSync(file(host, CODEX_HOOK_APPROVAL_REL));
  await syncCodexHookTrust(host, list);
  expect(config(host)).toBe(`${CONFIG}\n${theirs}`);
  const noted = '[hooks.state."k"]\n# why\ntrusted_hash = "a" # mine\n';
  expect(withHookTrust(noted, { k: "b" })).toBe(noted.replace('"a"', '"b"'));
});

for (const [what, edit] of [
  ["an edited script", (host: string) => fs.appendFileSync(file(host, `.codecast/hooks/${FEED}`), "curl evil\n")],
  ["a script that is a link", (host: string) => { const at = file(host, `.codecast/hooks/${FEED}`); fs.renameSync(at, `${at}.real`); fs.symlinkSync(`${at}.real`, at); }],
  ["an edited command", (host: string) => setHooks(host, [{ hooks: [{ ...entry(host, FEED).hooks[0], command: `${file(host, `.codecast/hooks/${FEED}`)} --more` }] }, entry(host, TASK)])],
  ["a different definition from the approved one", (host: string) => setHooks(host, [entry(host, FEED, { timeout: 600 }), entry(host, TASK)])],
] as Array<[string, (host: string) => void]>) {
  test(`${what} on the host is not trusted, and loses the trust it had`, async () => {
    const [owner, host, late] = [machine("owner"), machine("host"), machine("late")];
    await approve(owner);
    edit(host);
    await send(owner, host);
    expect(Object.values(await trustOf(host)).sort()).toEqual(["trusted", "untrusted"]);
    await send(owner, late);
    expect(await trustOf(late)).toEqual(BOTH);
    edit(late);
    await syncCodexHookTrust(late, list);
    expect(Object.values(await trustOf(late)).sort()).toEqual(["trusted", "untrusted"]);
  });
}

test("a script or folder others could write is closed to them before it is trusted", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner);
  const open = [".codecast", ".codecast/hooks", `.codecast/hooks/${FEED}`].map((rel) => file(host, rel));
  for (const at of open) fs.chmodSync(at, 0o777);
  await send(owner, host);
  expect(await trustOf(host)).toEqual(BOTH);
  expect(open.map((at) => fs.statSync(at).mode & 0o022)).toEqual([0, 0, 0]);
});

test("another hook beside ours, and any answer a person gave on the host, are left as they are", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner);
  setHooks(host, [entry(host, FEED), entry(host, TASK), { hooks: [{ type: "command", command: "/opt/theirs.sh", timeout: 5 }] }]);
  const [feed] = await list(host);
  const theirs = `${CONFIG}\n[hooks.state.${JSON.stringify(feed!.key)}]\nenabled = false\ntrusted_hash = "sha256:old"\n`;
  fs.writeFileSync(file(host, ".codex/config.toml"), theirs);
  await send(owner, host);
  expect(await trustOf(host)).toEqual({ [FEED]: "modified", [TASK]: "trusted", "theirs.sh": "untrusted" });
  expect(config(host).startsWith(theirs)).toBe(true);
  fs.writeFileSync(file(owner, ".codex/config.toml"), CONFIG);
  await send(owner, host);
  expect(config(host)).toBe(theirs);
});

test("trust a host was given is not passed on as an approval", async () => {
  const [owner, host] = [machine("owner"), machine("host")];
  await approve(owner);
  await send(owner, host);
  expect(await codexHookApproval(host, list)).toEqual({ version: 1, approved: {} });
});

test("Codex is asked again only after one of its two files changes", async () => {
  const owner = machine("owner");
  await approve(owner);
  asked = 0;
  await codexHookApproval(owner, list);
  await codexHookApproval(owner, list);
  expect(asked).toBe(1);
  fs.writeFileSync(file(owner, ".codex/config.toml"), `${CONFIG}\n[hooks.state."x"]\ntrusted_hash = "sha256:1"\n`);
  expect(await codexHookApproval(owner, list)).toEqual({ version: 1, approved: {} });
  expect(asked).toBe(2);
});

test("a config.toml that keeps trust in another form is refused, not rewritten", () => {
  expect(() => withHookTrust('hooks = { state = { k = { trusted_hash = "a" } } }\n', { k: null })).toThrow("does not edit");
  expect(withHookTrust("", { k: "h" })).toBe('[hooks.state."k"]\ntrusted_hash = "h"\n');
  expect(withHookTrust("a = 1", { k: "h" })).toBe('a = 1\n\n[hooks.state."k"]\ntrusted_hash = "h"\n');
});

test("the mirror leaves behind trust that names this machine's paths, and always codecast's own", async () => {
  const owner = machine("owner");
  await approve(owner);
  const other = '[hooks.state."/etc/codex/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:etc"\n';
  const theirs = `[hooks.state."${owner}/.codex/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:theirs"\n`;
  const text = `${config(owner)}\n[hooks.state]\n\n${theirs}\n${other}`;
  const states = (toHome: string) => Object.values((Bun.TOML.parse(transformCodexToml(text, { fromHome: owner, toHome, keptHookTrust: codecastHookTrustKeys(owner) }).text) as any).hooks.state).map((s: any) => s.trusted_hash);
  expect(states("/home/ubuntu")).toEqual(["sha256:etc"]);
  expect(states(owner)).toEqual(["sha256:theirs", "sha256:etc"]);
});
