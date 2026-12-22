// FIRST import: it moves this process onto a private tmux server before daemon.js
// snapshots the environment.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hibernationConcurrencyForTests as h } from "./daemon.js";
import { codexProviderIn } from "./codexDefaultModel.js";
import { generateCodexJsonl, writeCodexSession } from "./jsonlGenerator.js";
import { waitFor } from "./test-helpers/messagingHarness.js";
import { hasTmux, tmuxRun } from "./tmux.js";

// The daemon's own resume against the installed Codex, on a temp HOME, with a
// local stand-in for the model. A rebuilt transcript has to open and answer;
// one Codex cannot find has to fail the delivery, because Codex paints a live
// looking composer for a moment before it exits (ct-116387).

const KEEPALIVE = `cx-rebuilt-keepalive-${process.pid}`;

describe.skipIf(!hasTmux() || !Bun.which("codex"))("resuming a rebuilt Codex transcript", () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-rebuilt-home-")));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-rebuilt-")));
  const codexHome = path.join(home, ".codex");
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  const asked: string[] = [];
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        asked.push(await request.text());
        const answer = { type: "message", role: "assistant", id: "answer", status: "completed", content: [{ type: "output_text", text: "ANSWERED", annotations: [] }] };
        const events = [
          { type: "response.created", response: { id: "response", status: "in_progress", output: [] } },
          { type: "response.output_item.done", output_index: 0, item: answer },
          { type: "response.completed", response: { id: "response", status: "completed", output: [answer], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
        ];
        return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      },
    });
    process.env.HOME = home;
    delete process.env.CODEX_HOME;
    fs.mkdirSync(codexHome);
    fs.writeFileSync(path.join(codexHome, "config.toml"), `model = "gpt-6-astra"\nmodel_provider = "local"\ncheck_for_update_on_startup = false\n[model_providers.local]\nname = "local"\nbase_url = "http://127.0.0.1:${server.port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
    expect(tmuxRun(["new-session", "-d", "-s", KEEPALIVE]).status).toBe(0);
    tmuxRun(["set-option", "-g", "default-command", `HOME='${home}' PATH='${process.env.PATH}' exec bash --norc --noprofile`]);
  });

  afterAll(() => {
    for (const name of (tmuxRun(["list-sessions", "-F", "#{session_name}"]).stdout?.toString() ?? "").split("\n")) {
      if (name.startsWith("cx-resume-")) tmuxRun(["kill-session", "-t", name]);
    }
    tmuxRun(["set-option", "-gu", "default-command"]);
    tmuxRun(["kill-session", "-t", KEEPALIVE]);
    server.stop(true);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const rebuilt = async (id: string, name?: string) => {
    const timestamp = "2026-12-20T00:00:00.000Z";
    const { jsonl } = generateCodexJsonl({
      conversation: { id: "conversation", title: "t", session_id: id, agent_type: "codex", project_path: cwd, model: "gpt-6-astra", message_count: 2, started_at: timestamp, updated_at: timestamp },
      messages: [{ role: "user", content: "earlier question", timestamp }, { role: "assistant", content: "earlier answer", timestamp }],
    }, { sessionId: id, cwd, modelProvider: await codexProviderIn(codexHome) });
    return writeCodexSession(jsonl, id, name, codexHome).filePath;
  };
  const resume = (id: string, content: string) => h.autoResumeSession(id, content, {}, cwd, `conv-${id}`, "codex", { userInitiated: true });

  // The names this cast writes, and the one earlier casts left on disk.
  test.each([undefined, "remote"])("opens and answers when written as %p", async (name) => {
    const id = crypto.randomUUID();
    await rebuilt(id, name);
    const message = `follow up for ${id}`;
    expect(await resume(id, message)).toBe(true);
    await waitFor(() => asked.some((body) => body.includes(message) && body.includes("earlier answer")));
  }, 60_000);

  test("a message to a session Codex cannot find is not counted as delivered", async () => {
    const id = crypto.randomUUID();
    await rebuilt(id, "codecast-fork"); // found by the daemon, never by `codex resume`
    const message = `lost message for ${id}`;
    expect(await resume(id, message).catch(() => false)).toBe(false);
    expect(asked.some((body) => body.includes(message))).toBe(false);
  }, 60_000);
});
