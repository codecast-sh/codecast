// Running an OpenCode session under a machine-local profile: start, resume, restart, blank launch and the refusals.
// OpenCode itself is a stub on PATH that only answers --version. A fake token stands in for any key, and the profile's
// folder is checked against every line, error and file the launch makes.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "./proc.js";
import { buildNonClaudeResumeCommand } from "./resumeCommand.js";
import { isOpencodeModelId } from "@codecast/shared/contracts/opencodeProfile";
import { opencodeProfileDirs, opencodeProfilesRoot } from "./opencodeProfileEnv.js";
import { opencodeProfileDbPath, stopOpencodeProfileStores } from "./opencodeProfileStores.js";
import { registerOpencodeStore, registeredOpencodeStores, rememberOpencodeStore, sessionExistsInOpencodeDb, unregisterOpencodeStore } from "./opencodeStorage.js";
import {
  OpencodeProfileLookupError,
  OpencodeProfileRefusedError,
  OpencodeProfileUnavailableError,
  carriedOpencodeProfile,
  noteOpencodeProfileOfMessage,
  opencodeBlankLaunch,
  opencodeProfileLaunchFor,
  opencodeResumeLaunch as opencodeResumePlan,
  opencodeResumeProblem,
  requestedOpencodeProfile,
  resetOpencodeVersionProbeForTests,
  startOpencodeProfileLaunch,
  type OpencodeProfileRow,
} from "./opencodeProfileLaunch.js";
import { UndeliverableMessageError } from "./terminalHold.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";

let root: string;
let home: string;
let stub: string;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-launch-o'brien-"));
  home = path.join(root, "home");
  stub = path.join(root, "stub");
  fs.mkdirSync(home);
  fs.mkdirSync(stub);
  pointCodecastDir(path.join(root, "codecast"));
  process.env.HOME = home;
  process.env.PATH = `${stub}:/usr/bin:/bin`;
  resetOpencodeVersionProbeForTests();
  installStub("opencode v2.5.1");
});

afterEach(() => {
  stopOpencodeProfileStores();
  for (const [dbPath] of registeredOpencodeStores()) unregisterOpencodeStore(dbPath);
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});

const configDir = (): string => path.join(root, "codecast");
const filesMade = (): string[] => (fs.existsSync(configDir()) ? fs.readdirSync(configDir()) : []);
const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;
/** A value no real key looks like, built at runtime so no key-shaped literal sits in the source. */
const fake = (name: string): string => `fake-${Buffer.from(name).toString("hex")}`;

/** A stand-in `opencode`: answers --version from a file and counts each time it is asked. It never runs a session. */
function installStub(version: string): void {
  fs.writeFileSync(path.join(stub, "version"), `${version}\n`);
  fs.writeFileSync(path.join(stub, "opencode"), [
    "#!/bin/sh",
    'dir="$(dirname "$0")"',
    'echo "$@" >> "$dir/calls"',
    'if [ "$1" = "--version" ]; then cat "$dir/version"; exit 0; fi',
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
}
const stubCalls = (): string[] => (fs.existsSync(path.join(stub, "calls")) ? fs.readFileSync(path.join(stub, "calls"), "utf8").trimEnd().split("\n") : []);

/** A profile as `cast opencode profile add` leaves it. */
function addProfile(id: string): void {
  const { data, config, state } = opencodeProfileDirs(id);
  for (const d of [data, config, state]) fs.mkdirSync(path.join(d, "opencode"), { recursive: true });
}

/** A session in a store of its own. */
function seed(file: string, sessionId: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.run("CREATE TABLE IF NOT EXISTS session(id TEXT,directory TEXT,title TEXT,version TEXT,project_id TEXT,slug TEXT,time_created INTEGER,time_updated INTEGER,parent_id TEXT,agent TEXT)");
  db.run("INSERT INTO session VALUES(?,?,?,?,?,?,?,?,?,?)", [sessionId, "/cwd", "t", "1", "p", "s", 1, 1, null, null]);
  db.close();
}
/** The store the machine's OpenCode keeps under HOME. */
const machineDb = (): string => path.join(home, ".local", "share", "opencode", "opencode.db");

/** A server whose row for each conversation is what the test says, as SyncService answers; it counts the reads. */
function server(rows: Record<string, OpencodeProfileRow | null | "unreadable"> = {}) {
  const errors: [string, string | undefined][] = [];
  const s = {
    errors,
    reads: 0,
    getProjectInfo: async (id: string) => {
      s.reads++;
      const row = rows[id];
      if (row === "unreadable") throw new Error("offline");
      return row ?? null;
    },
    setSessionError: async (id: string, error?: string) => { errors.push([id, error]); },
  };
  return s;
}

/** The launch of a resume, as the daemon makes it: the plan first, its line prepared once the pane is to start. */
async function opencodeResumeLaunch(s: ReturnType<typeof server>, conversationId: string | undefined, sessionId: string) {
  const plan = await opencodeResumePlan(s, conversationId, sessionId);
  if (!plan) return null;
  return { id: plan.id, command: async (line: string) => (await plan.prepare(line))[1], prefix: async () => (await plan.prepare("opencode"))[0] };
}

/** The environment a launch's prefix leaves for the program after it, read by a real shell. */
function envAfter(prefix: string, base: Record<string, string>, shell = "sh"): Record<string, string> {
  const ran = spawnSync(shell, ["-c", `${prefix}env`], { env: base, encoding: "utf8" });
  expect(ran.status).toBe(0);
  return Object.fromEntries(String(ran.stdout).trimEnd().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}

describe("a machine with no profile", () => {
  test("every entry point answers none with no server read, no file, no memo and no probe", async () => {
    const s = server({ c1: { opencode_profile: null } });
    expect(await opencodeProfileLaunchFor(s, "c1")).toBeNull();
    expect(await opencodeProfileLaunchFor(s, undefined)).toBeNull();
    expect(await startOpencodeProfileLaunch(s, "c1", {})).toBeNull();
    expect(await startOpencodeProfileLaunch(s, "c1", { model: "opencode/big-pickle" })).toBeNull();
    expect(await opencodeResumeLaunch(s, "c1", "ses_a")).toBeNull();
    expect(await opencodeResumeProblem(s, { session_id: "ses_a" }, "c1")).toBeUndefined();
    expect(await opencodeResumeProblem(s, { session_id: "ses_a", opencode_profile: null }, "c1")).toBeUndefined();
    expect(await opencodeBlankLaunch(s, "c1")).toEqual({ prefix: "" });
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: null, conversation_opencode_profile_model: null });
    expect(await opencodeResumeLaunch(s, "c1", "ses_a")).toBeNull();
    expect(s.reads).toBe(0);
    expect(s.errors).toEqual([]);
    expect(filesMade()).toEqual([]);
    expect(fs.existsSync(opencodeProfilesRoot())).toBe(false);
    expect(stubCalls()).toEqual([]);
  });

  test("an old server that sends no profile fields, and no fork, rebuild or switch flag, change nothing either", async () => {
    const s = server({});
    const flags = [{}, { fork: true }, { fork_api: true, parent_session_id: "ses_p" }, { force_reconstitute: true }, { switch_agent: true }];
    for (const flag of flags) expect(await opencodeResumeProblem(s, { session_id: "ses_a", ...flag }, "c1")).toBeUndefined();
    expect(s.reads).toBe(0);
    expect(filesMade()).toEqual([]);
  });

  test("the daemon's no-profile launch expressions are the ones it always had", () => {
    const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf-8");
    const start = functionBlock(source, "launchBlankAgentPane").text;
    expect(start).toContain(": { prefix: \"\" };");
    expect(source).toContain("let binaryArgs = sanitizeBinaryArgs(beforePrompt(rawLaunchArgs, [...nm.args, ...(await ownServerArgs(agentType, rawLaunchArgs, binary))])); if (opencodeProfile) binaryArgs = opencodeProfile.args(binaryArgs);");
    expect(source).toContain('const keyPrefix = opencodeProfile ? "" : providerKeySourcePrefix(agentType, CONFIG_DIR);');
    expect(source).toContain('{ prefix: opencodeProfile?.prefix ?? "", account: undefined }');
    expect(source).toContain("[resumeAccountPrefix, resumeCmd] = opencodeProfile ? await opencodeProfile.prepare(resumeCmd) : [resumeAccountPrefix, resumeCmd];");
    expect(functionBlock(source, "resumeLaunchLine").text).toContain('${a.profiled ? "" : providerKeySourcePrefix(a.agentType, CONFIG_DIR)}');
  });
});

describe("starting a session under a profile", () => {
  test("names the profile, and puts the model and --standalone on the launch in place of any other model", async () => {
    addProfile("work");
    const s = server();
    const launch = await startOpencodeProfileLaunch(s, "c1", { opencode_profile: "work", model: "gw/main" });
    expect(launch?.id).toBe("work");
    expect(launch?.model).toBe("gw/main");
    expect(launch?.args(["--auto", "-m", "machine/other"])).toEqual(["--auto", "-m", "gw/main", "--standalone"]);
    expect(launch?.args(["--auto", "--model=machine/other", "--standalone"])).toEqual(["--auto", "-m", "gw/main", "--standalone"]);
    expect(launch?.command("opencode -s ses_a -m x/y")).toBe("opencode -s ses_a -m gw/main --standalone");
    expect(s.reads).toBe(0); // the command named it
    expect(s.errors).toEqual([]);
  });

  test("a model that is not a plain id never reaches the launch line, and the configured model stays", async () => {
    addProfile("work");
    const url = ["https:", "", "gateway.invalid", "v1"].join("/");
    const launch = await startOpencodeProfileLaunch(server(), "c1", { opencode_profile: "work", model: url });
    expect(launch?.model).toBeUndefined();
    expect(isOpencodeModelId(url)).toBe(false);
    expect(launch?.args(["--auto", "-m", "machine/other"])).toEqual(["--auto", "-m", "machine/other", "--standalone"]);
  });

  test("the prefix sources a 0600 file in the codecast dir: the profile's tree is in the file and on no command line", async () => {
    addProfile("work");
    const launch = await startOpencodeProfileLaunch(server(), "c1", { opencode_profile: "work" });
    const file = path.join(configDir(), "opencode-profile-work.sh");
    expect(launch?.prefix).toBe(`. '${file.replace(/'/g, "'\\''")}' && `);
    expect(modeOf(file)).toBe(0o600);
    const { dir, data, config, state } = opencodeProfileDirs("work");
    const text = fs.readFileSync(file, "utf8");
    for (const p of [data, config, state]) expect(text).toContain(p.replace(/'/g, "'\\''")); // the test dir has a quote in it, so the file quotes it
    for (const p of [dir, data, config, state]) {
      expect(launch?.prefix).not.toContain(p);
      expect(launch?.command("opencode -s ses_a")).not.toContain(p);
      expect(launch?.args(["--auto"]).join(" ")).not.toContain(p);
    }
  });

  test("the shell the pane runs ends with the profile's roots and only the allowlisted names", async () => {
    addProfile("work");
    const launch = await startOpencodeProfileLaunch(server(), "c1", { opencode_profile: "work" });
    const base: Record<string, string> = {
      PATH: "/usr/bin:/bin", HOME: home, LANG: "C", LC_ALL: "C", EDITOR: "vi", SSH_AUTH_SOCK: "/run/agent.sock", TMUX: "/tmp/tmux-1/default,1,0", TMUX_PANE: "%3",
      XDG_DATA_HOME: "/machine/data", XDG_CONFIG_HOME: "/machine/config", XDG_STATE_HOME: "/machine/state", XDG_CACHE_HOME: "/machine/cache",
      AWS_CONFIG_FILE: "/machine/aws", CLOUDSDK_CONFIG: "/machine/gcloud",
    };
    // Names the code never mentions, and names OpenCode reads.
    const dropped = ["SOME_NEW_PROVIDER_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "COPILOT_GITHUB_TOKEN", "OPENROUTER_API_KEY", "OPENCODE_API_KEY", "OPENCODE_CONFIG", "OPENCODE_DB", "DBUS_SESSION_BUS_ADDRESS", "NPM_TOKEN", "weird_lower_name"];
    for (const name of dropped) base[name] = fake(name);
    for (const shell of ["sh", "bash"]) {
      if (spawnSync(shell, ["-c", "exit 0"]).status !== 0) continue;
      const env = envAfter(launch!.prefix, base, shell);
      const profile = opencodeProfileDirs("work");
      expect([env.XDG_DATA_HOME, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME]).toEqual([profile.data, profile.config, profile.state]);
      expect(env.AWS_CONFIG_FILE).toBe(path.join(profile.dir, "aws", "config"));
      expect(env.AWS_SHARED_CREDENTIALS_FILE).toBe(path.join(profile.dir, "aws", "credentials"));
      expect(env.CLOUDSDK_CONFIG).toBe(path.join(profile.dir, "gcloud"));
      for (const name of dropped) expect(env).not.toHaveProperty(name);
      expect(JSON.stringify(env)).not.toContain("fake-");
      expect({ PATH: env.PATH, HOME: env.HOME, LANG: env.LANG, LC_ALL: env.LC_ALL, EDITOR: env.EDITOR, SSH_AUTH_SOCK: env.SSH_AUTH_SOCK, XDG_CACHE_HOME: env.XDG_CACHE_HOME, TMUX_PANE: env.TMUX_PANE })
        .toEqual({ PATH: "/usr/bin:/bin", HOME: home, LANG: "C", LC_ALL: "C", EDITOR: "vi", SSH_AUTH_SOCK: "/run/agent.sock", XDG_CACHE_HOME: "/machine/cache", TMUX_PANE: "%3" });
    }
  });

  test("a profile that is not here fails closed: nothing is made, no probe runs, the session says why and the id is all it names", async () => {
    addProfile("work");
    const s = server();
    const err = await startOpencodeProfileLaunch(s, "c1", { opencode_profile: "gone" }).catch((e) => e);
    expect(err).toBeInstanceOf(OpencodeProfileUnavailableError);
    expect(err).toBeInstanceOf(UndeliverableMessageError);
    expect(err.message).toBe('OpenCode profile "gone" is not on this machine. Restore it, or start a new session.');
    expect(s.errors).toEqual([["c1", err.message]]);
    expect(filesMade().filter((f) => f.endsWith(".sh"))).toEqual([]); // the memo keeps what the start said, so a later launch refuses too
    expect(stubCalls()).toEqual([]);
    expect(err.message).not.toContain(root);
    // A later launch that names none does not turn it into a machine session: the row's answer is the profile.
    const later = await opencodeResumeLaunch(server({ c1: { opencode_profile: "gone" } }), "c1", "ses_a").catch((e) => e);
    expect(later).toBeInstanceOf(OpencodeProfileUnavailableError);
  });

  test("a directory without the data folder, or a link in its place, is not a profile", async () => {
    fs.mkdirSync(opencodeProfileDirs("bare").dir, { recursive: true });
    fs.mkdirSync(path.join(root, "elsewhere", "opencode"), { recursive: true });
    fs.mkdirSync(opencodeProfileDirs("linked").dir, { recursive: true });
    fs.symlinkSync(path.join(root, "elsewhere"), opencodeProfileDirs("linked").data);
    for (const id of ["bare", "linked", "../escape", "Upper"]) {
      expect(await startOpencodeProfileLaunch(server(), "c1", { opencode_profile: id }).catch((e) => e)).toBeInstanceOf(OpencodeProfileUnavailableError);
    }
  });
});

describe("OpenCode v2", () => {
  test("v1 is refused with the update message, before a file is written", async () => {
    addProfile("work");
    installStub("opencode v1.18.31");
    const s = server();
    const err = await startOpencodeProfileLaunch(s, "c1", { opencode_profile: "work" }).catch((e) => e);
    expect(err).toBeInstanceOf(OpencodeProfileRefusedError);
    expect(err.message).toContain("update OpenCode to use profiles");
    expect(s.errors).toEqual([["c1", err.message]]);
    expect(filesMade().filter((f) => f.endsWith(".sh"))).toEqual([]);
  });

  test("an unreadable version is refused too, and v2 is found once it is updated, with no restart", async () => {
    addProfile("work");
    installStub("not a version");
    expect(await startOpencodeProfileLaunch(server(), "c1", { opencode_profile: "work" }).catch((e) => e)).toBeInstanceOf(OpencodeProfileRefusedError);
    installStub("2.6.4");
    expect((await startOpencodeProfileLaunch(server(), "c1", { opencode_profile: "work" }))?.id).toBe("work");
  });

  test("is probed once per daemon life, and only by a profile launch", async () => {
    addProfile("work");
    expect(await opencodeProfileLaunchFor(server(), "c0", null)).toBeNull();
    expect(stubCalls()).toEqual([]);
    for (const id of ["c1", "c2", "c3"]) await startOpencodeProfileLaunch(server(), id, { opencode_profile: "work" });
    expect(stubCalls()).toEqual(["--version"]);
    resetOpencodeVersionProbeForTests();
    await startOpencodeProfileLaunch(server(), "c4", { opencode_profile: "work" });
    expect(stubCalls()).toEqual(["--version", "--version"]);
  });

  test("the probe runs under the profile's environment, which holds no key", async () => {
    addProfile("work");
    process.env.OPENCODE_API_KEY = fake("opencode");
    fs.writeFileSync(path.join(stub, "opencode"), ['#!/bin/sh', 'env > "$(dirname "$0")/probe-env"', 'echo "opencode v2.5.1"', ""].join("\n"), { mode: 0o755 });
    await startOpencodeProfileLaunch(server(), "c1", { opencode_profile: "work" });
    const seen = fs.readFileSync(path.join(stub, "probe-env"), "utf8");
    expect(seen).not.toContain("fake-");
    expect(seen).toContain(`XDG_DATA_HOME=${opencodeProfileDirs("work").data}`);
  });
});

describe("resuming under a profile", () => {
  const SES = "ses_resumeone";

  test("the profile the command carries launches the resume, with no server read", async () => {
    addProfile("work");
    seed(opencodeProfileDbPath("work"), SES);
    const s = server();
    const args = { session_id: SES, opencode_profile: "work", opencode_profile_model: "gw/main" };
    expect(carriedOpencodeProfile(args)).toEqual({ id: "work", model: "gw/main" });
    expect(await opencodeResumeProblem(s, args, "c1")).toBeUndefined();
    const launch = await opencodeResumeLaunch(s, "c1", SES);
    // The profile's stored model is a start's default: a resume keeps the session's own model, as Codex's thread/resume does.
    expect(await launch?.command(`opencode -s ${SES}`)).toBe(`opencode -s ${SES} --standalone`);
    expect(s.reads).toBe(0);
  });

  test("the model the resume line already names is kept as the machine would run it, never replaced by the raw key", async () => {
    addProfile("work");
    seed(opencodeProfileDbPath("work"), SES);
    await opencodeResumeProblem(server(), { session_id: SES, opencode_profile: "work", opencode_profile_model: "gw/main" }, "c1");
    const launch = await opencodeResumeLaunch(server(), "c1", SES);
    // A line with no model stays with none: the profile's stored model is a start's default.
    expect(await launch?.command(`opencode -s ${SES}`)).toBe(`opencode -s ${SES} --standalone`);
    expect(await launch?.command(`opencode -s ${SES} -m gw/small`)).toBe(`opencode -s ${SES} -m gw/small --standalone`);
  });

  test("a resume naming a catalog model keeps the line buildNonClaudeResumeCommand made, with only --standalone added", async () => {
    addProfile("work");
    seed(opencodeProfileDbPath("work"), SES);
    await opencodeResumeProblem(server(), { session_id: SES, opencode_profile: "work", opencode_profile_model: "gw/main" }, "c1");
    const launch = await opencodeResumeLaunch(server(), "c1", SES);
    for (const [model, mapped] of [["sonnet", `opencode -s ${SES} -m anthropic/claude-sonnet-5`], ["default", `opencode -s ${SES}`], ["gw/main", `opencode -s ${SES} -m gw/main`]] as const) {
      const line = buildNonClaudeResumeCommand("opencode", SES, { model }) as string;
      expect(line).toBe(mapped);
      expect(await launch?.command(line)).toBe(`${mapped} --standalone`);
    }
  });

  test("a resume that is not carried out probes nothing and writes no file: only prepare does", async () => {
    addProfile("work");
    seed(opencodeProfileDbPath("work"), SES);
    const plan = await opencodeResumePlan(server({ c1: { opencode_profile: "work" } }), "c1", SES);
    expect(plan?.id).toBe("work");
    expect(stubCalls()).toEqual([]);
    expect(filesMade().filter((f) => f.endsWith(".sh"))).toEqual([]);
    await plan?.prepare(`opencode -s ${SES}`);
    expect(stubCalls()).toEqual(["--version"]);
    expect(filesMade().filter((f) => f.endsWith(".sh"))).toEqual(["opencode-profile-work.sh"]);
  });

  test("a profile that has gone is refused by the preflight, before anything is stopped", async () => {
    const s = server();
    const problem = await opencodeResumeProblem(s, { session_id: SES, opencode_profile: "gone" }, "c1");
    expect(problem).toBe('OpenCode profile "gone" is not on this machine. Restore it, or start a new session.');
    expect(s.errors).toEqual([["c1", problem]]);
    expect(stubCalls()).toEqual([]);
  });

  test("a session the profile's store lacks is refused, since rebuilding it would put it in the machine's store", async () => {
    addProfile("work");
    seed(machineDb(), SES); // the machine's store has it, the profile's does not
    const s = server();
    await opencodeResumeProblem(s, { session_id: SES, opencode_profile: "work" }, "c1");
    const err = await opencodeResumeLaunch(s, "c1", SES).catch((e) => e);
    expect(err).toBeInstanceOf(OpencodeProfileRefusedError);
    expect(err).toBeInstanceOf(UndeliverableMessageError);
    expect(err.message).toContain("rebuilding one is not supported for profiles yet");
    expect(s.errors.at(-1)).toEqual(["c1", err.message]);
    expect(filesMade().filter((f) => f.endsWith(".sh"))).toEqual([]);
  });

  test("a session with no profile resumes as it did, on a machine that has profiles", async () => {
    addProfile("work");
    const s = server({ c1: { opencode_profile: null } });
    expect(await opencodeResumeProblem(s, { session_id: SES, opencode_profile: null }, "c1")).toBeUndefined();
    expect(await opencodeResumeLaunch(s, "c1", SES)).toBeNull();
    expect(stubCalls()).toEqual([]);
  });
});

describe("a restart or an agent switch, which carry no profile of their own", () => {
  const SES = "ses_restartone";

  test("take the profile from the stamp on the pending message, with no server read", async () => {
    addProfile("work");
    seed(opencodeProfileDbPath("work"), SES);
    const s = server();
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: "work", conversation_opencode_profile_model: "gw/main" });
    // enqueueKillAndResume's resume args: no profile fields.
    expect(await opencodeResumeProblem(s, { session_id: SES, conversation_id: "c1", agent_type: "opencode" }, "c1")).toBeUndefined();
    const launch = await opencodeResumeLaunch(s, "c1", SES);
    expect(await launch?.command(`opencode -s ${SES}`)).toBe(`opencode -s ${SES} --standalone`);
    expect(s.reads).toBe(0);
  });

  test("a switch of a profile session to another agent's rebuild is refused with the stamp alone", async () => {
    addProfile("work");
    const s = server();
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: "work" });
    const problem = await opencodeResumeProblem(s, { session_id: SES, switch_agent: true, force_reconstitute: true }, "c1");
    expect(problem).toContain("can't be forked, rebuilt, handed off or switched");
    expect(s.errors).toEqual([["c1", problem]]);
    expect(s.reads).toBe(0);
  });

  test("a message from a server that stamps none leaves the conversation to be read", async () => {
    addProfile("work");
    const s = server({ c1: { opencode_profile: "work" } });
    noteOpencodeProfileOfMessage("c1", {}); // the fields are left out
    seed(opencodeProfileDbPath("work"), SES);
    expect((await opencodeResumeLaunch(s, "c1", SES))?.id).toBe("work");
    expect(s.reads).toBe(1);
  });

  test("the store that holds the session names its profile when nothing else does, and a machine session stays the machine's", async () => {
    addProfile("work");
    const work = opencodeProfileDbPath("work");
    seed(work, SES);
    seed(machineDb(), "ses_machineone");
    registerOpencodeStore(work, "work");
    rememberOpencodeStore(SES, work);
    const s = server();
    expect((await opencodeResumeLaunch(s, "c1", SES))?.id).toBe("work");
    expect(await opencodeResumeLaunch(s, "c2", "ses_machineone")).toBeNull();
    // A profile seeded with a copy of the machine store holds an id the machine store has too: that one is the machine's.
    seed(work, "ses_machineone");
    rememberOpencodeStore("ses_machineone", work);
    expect(await opencodeResumeLaunch(s, "c3", "ses_machineone")).toBeNull();
  });

  test("the lookup that fails keeps the message queued, and starts nothing", async () => {
    addProfile("work");
    const s = server({ c1: "unreadable" });
    const err = await opencodeResumeLaunch(s, "c1", SES).catch((e) => e);
    expect(err).toBeInstanceOf(OpencodeProfileLookupError);
    expect(err).not.toBeInstanceOf(UndeliverableMessageError);
    expect(s.errors).toEqual([]);
    expect(stubCalls()).toEqual([]);
    expect(filesMade().filter((f) => f.endsWith(".sh"))).toEqual([]);
  });

  test("a row that cannot be read falls back to what this machine last heard", async () => {
    addProfile("work");
    seed(opencodeProfileDbPath("work"), SES);
    await opencodeResumeLaunch(server({ c1: { opencode_profile: "work", opencode_profile_model: "gw/main" } }), "c1", SES);
    // A new daemon, offline: the memo answers.
    expect((await opencodeResumeLaunch(server({ c1: "unreadable" }), "c1", SES))?.id).toBe("work");
  });
});

describe("a session that lives only in a profile's store resumes under that profile, whatever else says", () => {
  const SES = "ses_storeonly";
  /** The session is in the `work` store alone, which the watcher has seen. */
  function inWorkStore(): void {
    addProfile("work");
    const work = opencodeProfileDbPath("work");
    seed(work, SES);
    registerOpencodeStore(work, "work");
    rememberOpencodeStore(SES, work);
  }

  test("a stamp that says none (a conversation the watcher found in the store has no profile on its row)", async () => {
    inWorkStore();
    const s = server({ c1: { opencode_profile: null } });
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: null });
    expect(await opencodeResumeProblem(s, { session_id: SES, fork: true }, "c1")).toContain("can't be forked");
    const launch = await opencodeResumeLaunch(s, "c1", SES);
    expect(launch?.id).toBe("work");
    expect(await launch?.command(`opencode -s ${SES}`)).toBe(`opencode -s ${SES} --standalone`);
  });

  test("a resume_session that carries opencode_profile: null", async () => {
    inWorkStore();
    const s = server({ c1: { opencode_profile: null } });
    const args = { session_id: SES, opencode_profile: null };
    expect(await opencodeResumeProblem(s, { ...args, fork_api: true }, "c1")).toContain("can't be forked");
    expect(await opencodeResumeProblem(s, args, "c1")).toBeUndefined();
    const launch = await opencodeResumeLaunch(s, "c1", SES);
    expect(launch?.id).toBe("work");
    expect(await launch?.command(`opencode -s ${SES}`)).toContain("--standalone");
  });

  test("a resume with no conversation at all", async () => {
    inWorkStore();
    const s = server();
    expect(await opencodeResumeProblem(s, { session_id: SES, switch_agent: true }, undefined)).toContain("can't be forked");
    const launch = await opencodeResumeLaunch(s, undefined, SES);
    expect(launch?.id).toBe("work");
    expect(await launch?.command(`opencode -s ${SES}`)).toBe(`opencode -s ${SES} --standalone`);
    expect(s.reads).toBe(0);
  });

  test("a carried profile that is another one does not move it out of the store that holds it", async () => {
    inWorkStore();
    addProfile("other");
    const s = server();
    expect((await opencodeResumeLaunch(s, "c1", SES))?.id).toBe("work");
    expect(await opencodeResumeProblem(s, { session_id: SES, opencode_profile: "other", fork: true }, "c1")).toContain("can't be forked");
    expect((await opencodeResumeLaunch(s, "c1", SES))?.id).toBe("work");
  });

  test("the store's profile that is gone from disk is refused, never run on the machine's login", async () => {
    inWorkStore();
    fs.rmSync(opencodeProfileDirs("work").dir, { recursive: true });
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: null });
    const err = await opencodeResumeLaunch(server(), "c1", SES).catch((e) => e);
    expect(err).toBeInstanceOf(OpencodeProfileUnavailableError);
  });
});

describe("after a daemon restart, which leaves the session-to-store map empty for an idle session", () => {
  const SES = "ses_idle";
  /** The session is in the `work` store, which is registered, but nothing has announced it (no rememberOpencodeStore). */
  function idleInWorkStore(): void {
    addProfile("work");
    const work = opencodeProfileDbPath("work");
    seed(work, SES);
    registerOpencodeStore(work, "work");
  }
  const refused = "can't be forked";

  test("the resume_session preflight refuses a fork, a forced rebuild and a fork_api of it", async () => {
    idleInWorkStore();
    for (const flag of [{ fork: true }, { force_reconstitute: true }, { switch_agent: true }]) {
      const problem = await opencodeResumeProblem(server({ c1: { opencode_profile: null } }), { session_id: SES, opencode_profile: null, ...flag }, "c1");
      expect(problem).toContain(refused);
    }
    expect(await opencodeResumeProblem(server(), { session_id: SES, opencode_profile: null }, "c1")).toBeUndefined();
  });

  test("a fork whose parent is in the store is refused, though the child's own row names no profile", async () => {
    idleInWorkStore();
    const args = { session_id: "ses_child", opencode_profile: null, fork_api: true, parent_session_id: SES };
    expect(await opencodeResumeProblem(server(), args, "c2")).toContain(refused);
  });

  test("the launch resolves to the profile with no scan from the daemon", async () => {
    idleInWorkStore();
    const s = server({ c1: { opencode_profile: null } });
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: null });
    const launch = await opencodeResumeLaunch(s, "c1", SES);
    expect(launch?.id).toBe("work");
    expect(await launch?.command(`opencode -s ${SES}`)).toBe(`opencode -s ${SES} --standalone`);
  });
});

describe("the scan a resume already made", () => {
  const SES = "ses_scanned";
  function idleInWorkStore(): void {
    addProfile("work");
    const work = opencodeProfileDbPath("work");
    seed(work, SES);
    registerOpencodeStore(work, "work");
  }

  test("is trusted when the caller says it ran it, so the daemon path opens each store once", async () => {
    idleInWorkStore();
    const noted = () => noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: null });
    noted();
    // The caller scanned (the daemon's storeLacksSession): the holder is known, and the plan names it.
    expect(sessionExistsInOpencodeDb(SES)).toBe(true);
    expect((await opencodeResumePlan(server(), "c1", SES, true))?.id).toBe("work");
    // No scan by the caller and none by the launch: the holder is not looked up again.
    unregisterOpencodeStore(opencodeProfileDbPath("work"));
    registerOpencodeStore(opencodeProfileDbPath("work"), "work");
    noted();
    expect(await opencodeResumePlan(server(), "c1", SES, true)).toBeNull();
    // Left out, the launch scans for itself, as every other caller needs.
    expect((await opencodeResumePlan(server(), "c1", SES))?.id).toBe("work");
  });
});

describe("a fork, rebuild, handoff or switch of a profile session", () => {
  test("is refused with a clear message before anything changes, and the session says why", async () => {
    addProfile("work");
    seed(opencodeProfileDbPath("work"), "ses_parent");
    registerOpencodeStore(opencodeProfileDbPath("work"), "work");
    rememberOpencodeStore("ses_parent", opencodeProfileDbPath("work"));
    const flags = [{ fork: true }, { fork_api: true }, { fork_fast_path: true }, { force_reconstitute: true }, { switch_agent: true }];
    for (const flag of flags) {
      const s = server();
      const problem = await opencodeResumeProblem(s, { session_id: "ses_a", opencode_profile: "work", ...flag }, "c1");
      expect(problem).toBe("OpenCode profile sessions can't be forked, rebuilt, handed off or switched to another agent yet.");
      expect(s.errors).toEqual([["c1", problem]]);
    }
    // A fork of a profile session, whose own conversation carries no profile: the parent's store says it.
    const s = server();
    expect(await opencodeResumeProblem(s, { session_id: "ses_child", opencode_profile: null, fork_api: true, parent_session_id: "ses_parent" }, "c2")).toContain("can't be forked");
    // Resuming plainly is not refused.
    expect(await opencodeResumeProblem(server(), { session_id: "ses_parent", opencode_profile: "work" }, "c1")).toBeUndefined();
  });

  test("the daemon refuses before it kills, tears down or rebuilds", () => {
    const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf-8");
    const resume = source.slice(source.indexOf('case "resume_session": {'), source.indexOf('case "resume_session": {') + 40_000);
    const check = resume.indexOf("opencodeResumeProblem(syncServiceRef, parsed, conversationId)");
    expect(check).toBeGreaterThan(0);
    for (const step of ["markLaunched(", "clearConversationDeliveryAndResumeState(", "teardownConversationBackendsLive(", "rebuildOpencodeSession("]) {
      expect(resume.indexOf(step)).toBeGreaterThan(check);
    }
    const inner = functionBlock(source, "autoResumeSessionInner").text;
    const launch = inner.indexOf("opencodeResumeLaunch(syncServiceRef, conversationId, sessionId, true)");
    expect(launch).toBeGreaterThan(inner.indexOf("const storeLacksSession ="));
    for (const step of ["rebuildOpencodeSession(", "kill-session", "relocateForeignOccupant("]) expect(inner.indexOf(step)).toBeGreaterThan(launch);
    expect(inner).toContain("profiled: !!opencodeProfile");
    // The probe and the env file wait until the session is known not to be running, and before anything is replaced.
    const prepare = inner.indexOf("opencodeProfile.prepare(resumeCmd)");
    expect(prepare).toBeGreaterThan(inner.indexOf("if (await reuseLiveSession(live, agentType)) return true;"));
    expect(prepare).toBeGreaterThan(inner.indexOf("if (refuseSecondCopy(live)) return false;"));
    expect(prepare).toBeLessThan(inner.indexOf("relocateForeignOccupant("));
  });
});

describe("a blank pane for a profile's conversation", () => {
  test("starts under the profile, with its own prefix, --standalone and the entry the pane binding matches", async () => {
    addProfile("work");
    const blank = await opencodeBlankLaunch(server({ c1: { opencode_profile: "work", opencode_profile_model: "gw/main" } }), "c1");
    expect(blank.prefix).toStartWith(". '");
    expect(blank).toMatchObject({ opencodeProfile: "work" });
    expect(blank.launchArgs?.([])).toEqual(["-m", "gw/main", "--standalone"]);
  });

  test("a configured -m in the pane's own args is replaced once, never doubled", async () => {
    addProfile("work");
    const blank = await opencodeBlankLaunch(server({ c1: { opencode_profile: "work", opencode_profile_model: "gw/main" } }), "c1");
    expect(blank.launchArgs?.(["--auto", "-m", "x/y"])).toEqual(["--auto", "-m", "gw/main", "--standalone"]);
    expect(blank.launchArgs?.(["--model=x/y", "--auto"])).toEqual(["--auto", "-m", "gw/main", "--standalone"]);
    // A profile with no model of its own leaves the configured one, still a single flag.
    const plain = await opencodeBlankLaunch(server({ c2: { opencode_profile: "work" } }), "c2");
    expect(plain.launchArgs?.(["--auto", "-m", "x/y"])).toEqual(["--auto", "-m", "x/y", "--standalone"]);
  });

  test("never starts on the machine's login when the profile has gone", async () => {
    addProfile("work");
    const err = await opencodeBlankLaunch(server({ c1: { opencode_profile: "gone" } }), "c1").catch((e) => e);
    expect(err).toBeInstanceOf(OpencodeProfileUnavailableError);
  });
});

describe("the daemon's launch sites", () => {
  const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf-8");

  test("start_session resolves the profile before tearing anything down, never sources the machine's keys, and records it on the started entry", () => {
    const start = source.slice(source.indexOf('case "start_session": {'), source.indexOf('case "start_session": {') + 40_000);
    const resolve = start.indexOf("startOpencodeProfileLaunch(syncServiceRef, conversationId, parsed)");
    expect(resolve).toBeGreaterThan(0);
    expect(resolve).toBeLessThan(start.indexOf("teardownConversationBackendsLive(conversationId"));
    expect(start).toContain("...(opencodeProfile ? { opencodeProfile: opencodeProfile.id } : {})");
  });

  test("a blank pane records the profile on its started entry", () => {
    const blank = functionBlock(source, "launchBlankAgentPane").text;
    expect(blank).toContain("opencodeBlankLaunch(syncServiceRef, conversationId)");
    expect(blank).toContain("...(account.opencodeProfile ? { opencodeProfile: account.opencodeProfile } : {})");
    expect(blank).toContain("...(account.launchArgs?.(args) ?? args)");
    expect(blank).not.toContain("account.extra");
  });

  test("a pending message's stamp is noted before its delivery", () => {
    const note = source.indexOf("noteOpencodeProfileOfMessage(msg.conversation_id, msg)");
    expect(note).toBeGreaterThan(0);
    expect(note).toBeLessThan(source.indexOf("attempt = deliverMessage(", note));
  });

  test("the daemon loads the module only by dynamic import", () => {
    expect(source).not.toMatch(/^import .*opencodeProfileLaunch/m);
    expect(source.match(/import\("\.\/opencodeProfileLaunch\.js"\)/g)?.length).toBeGreaterThan(0);
  });
});

describe("what a launch puts nowhere", () => {
  test("the profile's folder, its roots and any key are in no error, session error or request", async () => {
    addProfile("work");
    process.env.OPENROUTER_API_KEY = fake("openrouter");
    const s = server();
    const seen: string[] = [];
    for (const attempt of [
      startOpencodeProfileLaunch(s, "c1", { opencode_profile: "gone" }),
      opencodeResumeProblem(s, { session_id: "ses_a", opencode_profile: "gone", fork: true }, "c1"),
      opencodeResumeLaunch(s, "c1", "ses_zzz"),
    ]) {
      const out = await attempt.catch((e) => e);
      seen.push(out instanceof Error ? out.message : String(out));
    }
    seen.push(...s.errors.map(([, e]) => String(e)));
    const wire = JSON.stringify(seen);
    for (const leak of [root, opencodeProfilesRoot(), opencodeProfileDirs("work").dir, "fake-", "XDG_"]) expect(wire).not.toContain(leak);
  });

  test("requestedOpencodeProfile reads only a string id", () => {
    expect(requestedOpencodeProfile({ opencode_profile: "work", model: "a/b" })).toEqual({ id: "work", model: "a/b" });
    expect(requestedOpencodeProfile({ opencode_profile: 3 as never })).toBeNull();
    expect(requestedOpencodeProfile({})).toBeNull();
  });
});
