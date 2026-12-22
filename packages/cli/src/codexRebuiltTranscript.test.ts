import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { rebuiltProviderFlag, resumableCodexTranscript } from "./codexRebuiltTranscript.js";
import { generateCodexJsonl, writeCodexSession } from "./jsonlGenerator.js";
import { getPosition, setPosition } from "./positionTracker.js";
import { isolateCodecastDirEachTest } from "./test-helpers/codecastDir.js";

isolateCodecastDirEachTest();

const ID = "019c95d9-ef8b-7d43-b08f-647d85b2e5a6";
let root: string;
let home: string;
beforeEach(() => { home = root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-rebuilt-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const setProvider = (provider: string) => fs.writeFileSync(path.join(home, "config.toml"), `model_provider = "${provider}"\n`);
const timestamp = "2026-12-20T00:00:00.000Z";
/** What every earlier cast wrote: the openai provider, whatever the machine runs. */
const rebuilt = () => generateCodexJsonl({
  conversation: { id: "c", title: "t", session_id: ID, agent_type: "codex", project_path: "/tmp/p", model: null, message_count: 1, started_at: timestamp, updated_at: timestamp },
  messages: [{ role: "user", content: "earlier question", timestamp }],
}, { sessionId: ID, cwd: "/tmp/p" }).jsonl;
const parts = (file: string) => { const text = fs.readFileSync(file, "utf8"); const at = text.indexOf("\n"); return { meta: JSON.parse(text.slice(0, at)), rest: text.slice(at) }; };

test("a rebuilt transcript has the only name `codex resume` finds", () => {
  expect(path.basename(writeCodexSession("{}\n", ID, undefined, home).filePath)).toStartWith("rollout-2");
});

test.each(["remote", "cc-import", "rollout"])("an older %s-* rebuild gets the name and provider that resume here, and is not uploaded again", async (name) => {
  setProvider("amazon-bedrock");
  const jsonl = rebuilt();
  const { filePath } = writeCodexSession(jsonl, ID, name, home);
  setPosition(filePath, Buffer.byteLength(jsonl));
  const next = await resumableCodexTranscript(filePath);
  expect(path.basename(next)).toBe(path.basename(filePath).replace(name, "rollout"));
  expect(fs.readdirSync(path.dirname(next))).toEqual([path.basename(next)]);
  expect(parts(next).meta.payload.model_provider).toBe("amazon-bedrock");
  expect(parts(next).rest).toBe(jsonl.slice(jsonl.indexOf("\n")));
  expect(getPosition(next)).toBe(fs.statSync(next).size);
  expect(await resumableCodexTranscript(next)).toBe(next);
  expect(rebuiltProviderFlag(next)).toBe("");
  const opened = (provider: string) => fs.appendFileSync(next, `${JSON.stringify({ type: "event_msg", payload: { model_provider_id: provider } })}\n`);
  opened("amazon-bedrock");
  expect(rebuiltProviderFlag(next)).toBe("");
  opened("openai");
  expect(rebuiltProviderFlag(next)).toBe(`-c 'model_provider="amazon-bedrock"'`);
});

test("on an OpenAI machine only the name changes", async () => {
  const jsonl = rebuilt();
  const { filePath } = writeCodexSession(jsonl, ID, "remote", home);
  expect(fs.readFileSync(await resumableCodexTranscript(filePath), "utf8")).toBe(jsonl);
});

test("the provider comes from the Codex home, also when a folder above it is named sessions", async () => {
  home = path.join(home, "sessions", "me", ".codex");
  fs.mkdirSync(home, { recursive: true });
  setProvider("amazon-bedrock");
  const { filePath } = writeCodexSession(rebuilt(), ID, undefined, home);
  expect(parts(await resumableCodexTranscript(filePath)).meta.payload.model_provider).toBe("amazon-bedrock");
});

test("a transcript Codex wrote, and an import the app-server opens by path, keep their name", async () => {
  setProvider("amazon-bedrock");
  const own = `${JSON.stringify({ type: "session_meta", payload: { id: ID, cli_version: "0.94.0", model_provider: "openai", base_instructions: { text: "You are Codex, an agent." } } })}\n`;
  const { filePath } = writeCodexSession(own, ID, undefined, home);
  expect(await resumableCodexTranscript(filePath)).toBe(filePath);
  expect(fs.readFileSync(filePath, "utf8")).toBe(own);
  expect(rebuiltProviderFlag(filePath)).toBe("");
  const { filePath: imported } = writeCodexSession(rebuilt(), ID, "codecast-fork", home);
  expect(await resumableCodexTranscript(imported)).toBe(imported);
});
