import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CodexAppServer } from "./codexAppServer.js";
import { launchModelHere } from "./codexDefaultModel.js";
import { sliceBetween } from "./test-helpers/sourceRegion.js";

const DEFAULT = { model: "gpt-6.3-astra", model_default: true };
const homes: string[] = [];
const homeWith = (config?: string) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-default-"));
  homes.push(home);
  if (config !== undefined) fs.writeFileSync(path.join(home, "config.toml"), config);
  return home;
};
afterAll(() => homes.forEach((home) => fs.rmSync(home, { recursive: true, force: true })));

const BEDROCK = 'model = "openai.gpt-6-astra"\nmodel_provider = "amazon-bedrock"\n';
const server = (provider: string | null) => ({ configuredProvider: async () => provider });

describe("the synced default model on this machine", () => {
  test("gives way to the machine's own model when its Codex is not on OpenAI", async () => {
    expect(await launchModelHere("codex", DEFAULT, "/p", server("amazon-bedrock"), homeWith())).toBeUndefined();
  });

  test("is used on an OpenAI machine, whether config names the provider or not", async () => {
    expect(await launchModelHere("codex", DEFAULT, "/p", server("openai"), homeWith())).toBe(DEFAULT.model);
    expect(await launchModelHere("codex", DEFAULT, "/p", server(null), homeWith())).toBe(DEFAULT.model);
  });

  test("a named model stands on any provider, as does another agent's default", async () => {
    expect(await launchModelHere("codex", { model: DEFAULT.model }, "/p", server("amazon-bedrock"), homeWith(BEDROCK))).toBe(DEFAULT.model);
    expect(await launchModelHere("claude", { model: "opus", model_default: true }, "/p", server("amazon-bedrock"), homeWith(BEDROCK))).toBe("opus");
  });

  test("reads config.toml when no app-server can answer", async () => {
    const stopped = new CodexAppServer({ log: () => {} });
    for (const source of [null, stopped]) {
      expect(await launchModelHere("codex", DEFAULT, "/p", source, homeWith(BEDROCK))).toBeUndefined();
      expect(await launchModelHere("codex", DEFAULT, "/p", source, homeWith('[profiles.x]\nmodel_provider = "amazon-bedrock"\n'))).toBe(DEFAULT.model);
      expect(await launchModelHere("codex", DEFAULT, "/p", source, homeWith())).toBe(DEFAULT.model);
    }
  });

  test("asks Codex for the config of the session's folder", async () => {
    const app = new CodexAppServer({ log: () => {} });
    const asked: unknown[] = [];
    (app as any).sendRequest = async (method: string, params: unknown) => { asked.push([method, params]); return { config: { model_provider: "amazon-bedrock" } }; };
    expect(await app.configuredProvider("/p")).toBe("amazon-bedrock");
    expect(asked).toEqual([["config/read", { cwd: "/p" }]]);
  });

  test("both commands that launch Codex decide through it", () => {
    const daemon = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
    const start = sliceBetween(daemon, 'case "start_session": {', 'case "resume_session": {').text;
    expect(start).toContain("await launchModelHere(agentType, parsed, cwd, codexAppServerInstance)");
    expect(start).not.toMatch(/findModelOption\(agentType, requestedModelKey/);
    const resume = daemon.slice(daemon.indexOf('case "resume_session": {'));
    expect(resume.slice(0, resume.indexOf("if (!sessionId)"))).toContain("await launchModelHere(");
  });
});
