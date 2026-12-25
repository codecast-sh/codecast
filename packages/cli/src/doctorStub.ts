// The stand-in agent `cast doctor` and the delivery bench run in place of a real one.
import * as path from "node:path";
import { hasBin } from "./doctorClients.js";

// Constant source, parameterized entirely via argv, written into the scratch
// dir at run time. CommonJS + zero dependencies so any node/bun on PATH runs it.
//
// Pane contract with the daemon (see classifyTmuxLiveState / verifyTmuxSubmitAfterPaste):
//   - a visible ❯ marks the pane "idle" so injection proceeds
//   - a ● line after a reply marks the submit "processing" so the paste verifier
//     concludes cleanly instead of re-pasting
//   - readline in terminal mode gives the pre-paste clear sequence (Escape,
//     C-a, C-k) the same semantics it has against a real agent's input box
export const STUB_SOURCE = `// codecast doctor stub agent - minimal stand-in for a coding agent.
// argv: sessionId jsonlPath registryPath
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const { randomUUID } = require("crypto");

const [sessionId, jsonlPath, registryPath] = process.argv.slice(2);
if (!sessionId || !jsonlPath || !registryPath) {
  console.error("usage: stub.cjs <sessionId> <jsonlPath> <registryPath>");
  process.exit(2);
}

const cwd = process.cwd();
const line = (o) => JSON.stringify(o) + "\\n";
const now = () => new Date().toISOString();
const entry = (extra) => ({ uuid: randomUUID(), sessionId, cwd, timestamp: now(), ...extra });
const appendUser = (text) =>
  fs.appendFileSync(jsonlPath, line(entry({ type: "user", message: { role: "user", content: text } })));
const appendAssistant = (text) =>
  fs.appendFileSync(jsonlPath, line(entry({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } })));

// Register like the SessionStart hook does, so the daemon's findSessionProcess
// resolves this process (and its tmux pane) for message delivery.
let tty = "";
try { tty = execSync("ps -o tty= -p " + process.pid).toString().trim(); } catch {}
fs.mkdirSync(path.dirname(registryPath), { recursive: true });
fs.writeFileSync(registryPath, JSON.stringify({ pid: process.pid, tty, ts: Math.floor(Date.now() / 1000), term: "tmux" }));

// Bootstrap the conversation: one user + one assistant turn.
fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
const bootToken = process.env.DOCTOR_BOOT_TOKEN || "boot";
appendUser("codecast doctor self-test: say " + bootToken + " back");
appendAssistant(bootToken);

process.stdout.write("codecast doctor stub agent (session " + sessionId.slice(0, 8) + ")\\n\\u276F ");

const rl = require("readline").createInterface({ input: process.stdin, output: process.stdout, terminal: true });
rl.on("line", (raw) => {
  // Strip escape sequences (bracketed-paste markers) and control bytes the
  // paste can carry; what remains is the message as the daemon sent it.
  const text = String(raw)
    .replace(/\\x1b\\[[0-9;]*[A-Za-z~]/g, "")
    .replace(/[\\x00-\\x08\\x0b-\\x1f]/g, "")
    .trim();
  if (!text) { process.stdout.write("\\u276F "); return; }
  appendUser(text);
  const m = text.match(/pong-[a-z0-9]+/i);
  const reply = m ? m[0] : "echo: " + text;
  appendAssistant(reply);
  process.stdout.write("\\u25CF " + reply + "\\n\\u276F ");
});
process.on("SIGTERM", () => process.exit(0));
process.on("SIGHUP", () => process.exit(0));
`;

/** node preferred (matches how the npm-installed CLI runs); bun as fallback. */
export function resolveStubRuntime(): string | null {
  if (hasBin("node")) return "node";
  if (hasBin("bun")) return "bun";
  const base = path.basename(process.execPath).toLowerCase();
  if (base.includes("node") || base.includes("bun")) return process.execPath;
  return null;
}
