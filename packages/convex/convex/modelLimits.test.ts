// Every scheduled job that asks a model ends when the model never answers, and still does what it does without one
// (ct-120900). A model that never answers, on a clock that runs ahead. Synthetic data only.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { generateDisplaySummary } from "./agentTasks";
import { incidentDeps } from "./assistant/incidents";
import { generateNotes } from "./callNotesRun";
import { transcribeVoiceNote } from "./chat";
import { recoverContext } from "./handoff";
import { slowModel } from "./lib/modelClock.testkit";
import { transcribeAudio } from "./lib/recordingTranscription";
import { NO_TEAM_CONTENT_GATE } from "./lib/vendorGuard";
import { generateSummary } from "./transcripts";

const model = slowModel(() => null);
const openaiKey = process.env.OPENAI_API_KEY;
beforeEach(() => {
  model.install();
  process.env.OPENAI_API_KEY = "test-key";
});
afterEach(() => {
  model.restore();
  if (openaiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = openaiKey;
});

/** A job's context: `reads` answers its queries by name, and what it wrote is kept. */
const run = async (job: any, args: Record<string, unknown>, reads: Record<string, unknown>) => {
  const wrote: Array<[string, any]> = [];
  await job._handler({
    runQuery: async (ref: any) => reads[getFunctionName(ref)] ?? null,
    runMutation: async (ref: any, given: any) => { wrote.push([getFunctionName(ref), given]); return null; },
    storage: { get: async () => new Blob(["audio"], { type: "audio/webm" }) },
  }, args);
  return wrote;
};
/** How long each request was let run, in seconds. */
const waited = () => model.calls.map((c) => Math.round((c.ended_at! - c.at) / 1000));

const lines = Array.from({ length: 60 }, (_, i) => ({ seq: i, speaker: i % 2 ? "Ana" : "Ben", text: "We agreed to move the launch to Thursday after the review." }));
const call = { kind: "huddle", status: "ended", team_id: "t1", started_at: 0, ended_at: 600_000, last_seq: 59, lines };

test("a call's summary is marked failed", async () => {
  expect(await run(generateSummary, { transcript_id: "c1" }, { "transcripts:getForSummary": call })).toMatchObject([["transcripts:setSummary", { summary_status: "failed" }]]);
  expect(waited()).toEqual([60]);
});

test("a call's notes get longer, then are marked failed", async () => {
  expect(await run(generateNotes, { transcript_id: "c1" }, { "transcripts:getForSummary": call })).toMatchObject([["callNotesRun:setNotes", { notes_status: "failed" }]]);
  expect(waited()).toEqual([240]);
});

test("a session with a full context restarts on the brief made without a model", async () => {
  const source = { conversation_id: "s1", short_id: "jx7aaaa", title: "Launch page", agent_type: "claude_code", model: null, message_count: 2, project_path: null, git_root: null, task_short_id: null, plan_short_id: null, thread_state: null, handed_off_to_conversation_id: null };
  const messages = [{ role: "user", content: "Build the launch page" }, { role: "assistant", content: "The header is done" }];
  const wrote = await run(recoverContext, { conversation_id: "s1" }, { "handoff:recoveryInput": { mode: "brief", source, messages, latest: [], role_brief: null, last_summary: null, parked_at: 1 } });
  expect(wrote.map(([name]) => name)).toEqual(["handoff:applyContextRecovery"]);
  expect(wrote[0]![1].prompt).toContain("No model brief was available");
  expect(waited()).toEqual([90]);
});

test("a trigger's summary is left out", async () => {
  expect(await run(generateDisplaySummary, { task_id: "k1" }, { "agentTasks:getTaskForSummary": { prompt: "Check CI on main", title: "Check CI", schedule_type: "once" } })).toEqual([]);
  expect(waited()).toEqual([60]);
});

test("a provider that does not answer a ping is still down", async () => {
  expect(await incidentDeps.ping("anthropic", "claude-haiku-5-5")).toBe(false);
  expect(await incidentDeps.ping("openai", "openai/gpt-5.6-luna")).toBe(false);
  expect(waited()).toEqual([20, 20]);
});

test("a recording's transcription gets five minutes, then fails", async () => {
  await expect(transcribeAudio(NO_TEAM_CONTENT_GATE, new Blob(["audio"]), "recording.webm", 1000)).rejects.toThrow("no answer within 300s");
  expect(waited()).toEqual([300]);
});

test("a voice message stops waiting for its words", async () => {
  expect(await run(transcribeVoiceNote, { message_id: "m1", storage_id: "f1" }, { "closedPictures:isClosed": false })).toEqual([["chat:applyVoiceTranscription", { message_id: "m1", content: "" }]]);
  expect(waited()).toEqual([60]);
});
