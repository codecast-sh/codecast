// FIRST import: a private tmux server, before daemon.js snapshots the environment.
import { killIsolatedTmuxServer } from "./test-helpers/isolatedTmuxServer.js";
import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { injectViaTmux } from "./daemon.js";
import { waitFor } from "./test-helpers/messagingHarness.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { TerminalHoldError } from "./terminalHold.js";
import { tmuxRun } from "./tmux.js";

// Whether a message reached an agent is asked of the pane's processes, never of
// its words: a shell can draw an agent's ❯, and an agent can quote a crash.

const codecastDir = isolateCodecastDir();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-gone-"));
afterAll(() => { killIsolatedTmuxServer(); codecastDir.restore(); fs.rmSync(dir, { recursive: true, force: true }); });

/** A pane whose shell has prompt `ps1`, running a stand-in named `agent` that draws a composer and answers one line. */
async function pane(name: string, agent: string, body: string, ps1: string): Promise<string> {
  const file = path.join(dir, agent);
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  expect(tmuxRun(["new-session", "-d", "-s", name, "-x", "120", "-y", "30", `PS1='${ps1}' exec bash --norc --noprofile`]).status).toBe(0);
  tmuxRun(["send-keys", "-t", name, `'${file}'`, "Enter"]);
  await waitFor(() => screen(name).includes("Ready"));
  return `${name}:0.0`;
}
const screen = (name: string) => tmuxRun(["capture-pane", "-p", "-J", "-t", name]).stdout?.toString() ?? "";
const COMPOSER = "printf 'Ready\\n\\n❯ '";
// Spelled out: a Mac's `clear` leaves the scrollback, where the composer the line was typed into would still be read.
const CLEAR = "printf '\\033[H\\033[2J\\033[3J'";

for (const [label, ps1] of [["a ❯ theme", "❯ "], ["a plain shell", "$ "]] as const) {
  test.skipIf(!Bun.which("tmux"))(`an agent that exits as it takes the message, leaving ${label}, did not get it`, async () => {
    const target = await pane(`gone-${ps1 === "$ " ? "plain" : "glyph"}`, "claude", `${COMPOSER}; read -r line; ${CLEAR}`, ps1);
    const failed = await injectViaTmux(target, "please look at the build", "claude").then(() => null, (error: Error) => error);
    expect(failed?.message).toContain("SESSION_EXITED");
  }, 60_000);
}

test.skipIf(!Bun.which("tmux"))("a live agent whose transcript quotes a crash keeps the message it took", async () => {
  const target = await pane("alive", "claude", `${COMPOSER}; read -r line; ${CLEAR}; echo "the build exited with code 1: panic: core dumped"; echo '● thinking (esc to interrupt)'; sleep 60`, "$ ");
  await injectViaTmux(target, "please look at the build", "claude");
  expect(screen("alive")).toContain("core dumped");
}, 60_000);

// A trigger's own run (`claude -p`) prints nothing until it ends, so its pane shows only the shell line that started it,
// under whatever the login profile complained of. A "No such file" there reads as an exited agent, and messages to the
// run were tried every 5 s for as long as it lasted (2026-12-26).
test.skipIf(!Bun.which("tmux"))("a headless run in a pane that reads as exited is held until it ends", async () => {
  const file = path.join(dir, "headless", "claude");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "#!/bin/bash\ntouch \"$0.started\"; read -r -t 60 line; exit 0\n", { mode: 0o755 });
  expect(tmuxRun(["new-session", "-d", "-s", "headless", "-x", "120", "-y", "30", "echo '-bash: /home/me/.cargo/env: No such file or directory'; PS1='$ ' exec bash --norc --noprofile"]).status).toBe(0);
  tmuxRun(["send-keys", "-t", "headless", `'${file}' -p hello`, "Enter"]);
  await waitFor(() => fs.existsSync(`${file}.started`));
  const inject = () => injectViaTmux("headless:0.0", "please look at the build", "claude").then(() => null, (error: Error) => error);
  const held = await inject();
  expect(held).toBeInstanceOf(TerminalHoldError);
  expect((held as TerminalHoldError).holdReason).toContain("it goes out when the run ends");
  expect(screen("headless")).not.toContain("please look at the build");

  // Once the run ends the pane is a bare shell, and the message goes on to the resume path.
  tmuxRun(["send-keys", "-t", "headless", "Enter"]);
  await waitFor(() => screen("headless").trimEnd().endsWith("$"));
  expect((await inject())?.message).toContain("SESSION_EXITED");
}, 60_000);
