import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { sourceFilePrefix, requireSourced } from "./providerKeyLaunch.js";
import { spawnSync } from "./proc.js";
import { buildRunScript } from "./triggerRunLaunch.js";

// A pinned run's credential file that cannot be read stops the run. The tolerant source the machine's own launches
// use would carry on to the keychain login, which the pin said not to use.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pin-script-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const run = (accountPrefix: string, marker: string) => {
  const promptFile = path.join(dir, `${marker}.txt`);
  const scriptFile = path.join(dir, `${marker}.sh`);
  fs.writeFileSync(promptFile, "p");
  // The agent is `touch`: it leaves a file where the run would have started.
  const script = buildRunScript({ agentType: "claude", agentBin: `touch ${path.join(dir, marker + ".started")} #`, extraAgentArgs: [], promptFile, scriptFile, accountPrefix });
  fs.writeFileSync(scriptFile, script, { mode: 0o755 });
  const out = spawnSync("bash", [scriptFile], { encoding: "utf8" });
  return { status: out.status, stderr: String(out.stderr), started: fs.existsSync(path.join(dir, `${marker}.started`)), left: fs.existsSync(promptFile) || fs.existsSync(scriptFile) };
};

describe("a pinned launch's credential file", () => {
  it("is required: an unreadable file stops the script and cleans up after it", () => {
    const missing = path.join(dir, "no-such-file.env");
    const strict = run(requireSourced(sourceFilePrefix(missing)), "strict");
    expect(strict.status).toBe(1);
    expect(strict.started).toBe(false);
    expect(strict.left).toBe(false);
    expect(strict.stderr).toContain("did not start on another login");
  });

  it("is sourced when it is there, and the tolerant form still carries on without it", () => {
    const present = path.join(dir, "present.env");
    fs.writeFileSync(present, "export X=1\n");
    expect(run(requireSourced(sourceFilePrefix(present)), "ok").started).toBe(true);
    expect(run(sourceFilePrefix(path.join(dir, "gone.env")), "tolerant").started).toBe(true);
  });

  it("changes only the sourcing: a prefix with none is untouched", () => {
    expect(requireSourced("unset X; ")).toBe("unset X; ");
  });
});
