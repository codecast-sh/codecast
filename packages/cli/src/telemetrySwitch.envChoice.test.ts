// `cast start`, `cast restart` and first-run onboarding save CODECAST_TELEMETRY_DISABLED in daemon.state, because a launchd or
// systemd supervised daemon never sees the shell's export. The functions are driven here, never `cast` against a real config.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { logUploadsOff, noteHeartbeat, saveEnvChoice } from "./telemetrySwitch.js";

let dir: string;
let prevDir: string | undefined;
let prevEnv: string | undefined;

const stateFile = () => path.join(dir, "daemon.state");
const queueFile = () => path.join(dir, "log-queue.json");
const state = () => JSON.parse(fs.readFileSync(stateFile(), "utf-8")) as Record<string, unknown>;
const on = { CODECAST_TELEMETRY_DISABLED: "1" } as NodeJS.ProcessEnv;
const off = {} as NodeJS.ProcessEnv;
// The daemon's own process has no such variable: only the saved field can switch it off.
const daemonSees = () => {
  expect(process.env.CODECAST_TELEMETRY_DISABLED).toBeUndefined();
  return logUploadsOff();
};

beforeEach(() => {
  prevDir = process.env.CODECAST_DIR;
  prevEnv = process.env.CODECAST_TELEMETRY_DISABLED;
  delete process.env.CODECAST_TELEMETRY_DISABLED;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-telemetry-choice-"));
  pointCodecastDir(dir);
});

afterEach(() => {
  if (prevDir === undefined) delete process.env.CODECAST_DIR;
  else pointCodecastDir(prevDir);
  if (prevEnv === undefined) delete process.env.CODECAST_TELEMETRY_DISABLED;
  else process.env.CODECAST_TELEMETRY_DISABLED = prevEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("saveEnvChoice", () => {
  test("with the variable set it saves the field, and the daemon reads it with no env of its own", () => {
    fs.writeFileSync(stateFile(), JSON.stringify({ connected: true }));
    expect(daemonSees()).toBe(false);
    saveEnvChoice(queueFile(), on);
    expect(state()).toMatchObject({ connected: true, telemetryEnvDisabled: true });
    expect(daemonSees()).toBe(true);
  });

  test("it creates the state file on a first start, when the daemon has written none yet", () => {
    saveEnvChoice(queueFile(), on);
    expect(state()).toEqual({ telemetryEnvDisabled: true });
    expect(daemonSees()).toBe(true);
  });

  test.each(["true", " TRUE "])("%p counts, as it does for the switch", (value) => {
    saveEnvChoice(queueFile(), { CODECAST_TELEMETRY_DISABLED: value } as NodeJS.ProcessEnv);
    expect(daemonSees()).toBe(true);
  });

  test("without the variable it removes the field and uploads come back", () => {
    saveEnvChoice(queueFile(), on);
    saveEnvChoice(queueFile(), off);
    expect(state()).not.toHaveProperty("telemetryEnvDisabled");
    expect(daemonSees()).toBe(false);
  });

  test.each(["0", "false", ""])("%p counts as not set", (value) => {
    saveEnvChoice(queueFile(), on);
    saveEnvChoice(queueFile(), { CODECAST_TELEMETRY_DISABLED: value } as NodeJS.ProcessEnv);
    expect(daemonSees()).toBe(false);
  });

  test("turning it on drops the persisted queue once, and reports it", () => {
    fs.writeFileSync(queueFile(), JSON.stringify([{ level: "error", message: "old", timestamp: 1 }]));
    expect(saveEnvChoice(queueFile(), on)).toBe(true);
    expect(fs.existsSync(queueFile())).toBe(false);
    fs.writeFileSync(queueFile(), "[]");
    expect(saveEnvChoice(queueFile(), on)).toBe(false);
    expect(fs.existsSync(queueFile())).toBe(true);
  });

  test("turning it off keeps the queue, and an unset variable on a clean state writes nothing", () => {
    expect(saveEnvChoice(queueFile(), off)).toBe(false);
    expect(fs.existsSync(stateFile())).toBe(false);
    saveEnvChoice(queueFile(), on);
    fs.writeFileSync(queueFile(), "[]");
    expect(saveEnvChoice(queueFile(), off)).toBe(false);
    expect(fs.existsSync(queueFile())).toBe(true);
  });

  test("the server's opt-out and the saved field are separate: lifting one leaves the other", () => {
    noteHeartbeat({ telemetry_opt_out: true }, queueFile());
    saveEnvChoice(queueFile(), on);
    saveEnvChoice(queueFile(), off);
    expect(state()).toMatchObject({ telemetryOptOut: true });
    expect(daemonSees()).toBe(true);
    saveEnvChoice(queueFile(), on);
    noteHeartbeat({ telemetry_opt_out: false }, queueFile());
    expect(state()).toMatchObject({ telemetryEnvDisabled: true });
    expect(state()).not.toHaveProperty("telemetryOptOut");
    expect(daemonSees()).toBe(true);
  });

  test("a heartbeat never clears it, whatever the answer says", () => {
    saveEnvChoice(queueFile(), on);
    for (const reply of [{ telemetry_opt_out: false }, { telemetry_opt_out: true }, { sync_mode: "all" }, null]) {
      noteHeartbeat(reply, queueFile());
      expect(state()).toMatchObject({ telemetryEnvDisabled: true });
    }
  });
});

describe("who saves it (source)", () => {
  const index = fs.readFileSync(path.join(import.meta.dir, "index.ts"), "utf8");
  const callers = [...index.matchAll(/await saveTelemetryEnvChoice\(\)/g)].map((m) => m.index!);
  const around = (at: number) => index.slice(Math.max(0, index.lastIndexOf("\nasync function ", at), index.lastIndexOf('\n  .command("', at)), at);

  test("exactly onboarding, cast start and cast restart call it, each before it starts or stops the daemon", () => {
    expect(callers).toHaveLength(3);
    const [onboarding, start, restart] = callers.map(around);
    expect(onboarding).toContain("async function runOnboarding(");
    expect(start).toContain('.command("start")');
    expect(restart).toContain('.command("restart');
    const startAt = callers[1]!;
    expect(index.slice(startAt, startAt + 120)).toContain("startDaemon();");
  });

  test("no sync, enroll, rotate-token, update or autostart path touches the field", () => {
    expect(index.match(/saveEnvChoice/g)).toHaveLength(1);
    expect(index).not.toContain("telemetryEnvDisabled");
    for (const file of fs.readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.includes(".test."))) {
      if (file === "telemetrySwitch.ts") continue;
      expect(fs.readFileSync(path.join(import.meta.dir, file), "utf8")).not.toContain("telemetryEnvDisabled");
    }
  }, 120_000);
});
