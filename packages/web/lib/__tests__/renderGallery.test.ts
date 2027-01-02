// The render gallery (lib/renderGallery.ts) holds a row for every kind of thing
// a transcript draws. This test fails when a renderer learns something the
// gallery does not show: a new user-row kind, fence, tool family, `cast`
// command card, system subtype or failure banner. Fix it by adding the row to
// the gallery, not by loosening the test.
import { buildPassRuns } from "../passRuns";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { renderGalleryMessages, renderGalleryRecords, GALLERY_FLOW } from "../renderGallery";
import { pushedFlow } from "../line/flowPool";
import { flowDiagram } from "../line/flowDiagram";
import { classifyUserRows } from "../userRowKinds";
import { parseApiErrorContent, parseCastCommand } from "../../components/conversation/classify";
import { normalizeCastCategory } from "../../components/castCommand";
import type { UserMessageKind } from "../../components/conversation/types";
import { CLOUD_AGENT_ACTION_SUBTYPE } from "@codecast/shared/contracts";
import { DELIVERY_FAILED_SUBTYPE } from "@codecast/shared/contracts/deliveryFailed";
import { ANSWER_TOO_LATE_SUBTYPE } from "@codecast/shared/contracts/lateAnswer";
import { LINE_FENCE_LANG } from "@codecast/shared/contracts/lineChat";
import { VIEW_FENCE_LANG } from "../productViewRefs";
import { FLOW_FENCE_LANG, readFlowFence } from "../line/flowFence";
import { editRun } from "../line/flowEditCard";
import { editFromOutput } from "../line/flowEditFence";
import { pipelineCommandRepo } from "../line/flowCommandOutput";
import { CONVERSATION_FENCE_LANG } from "../conversationFence";
import { DIFF_FENCE } from "../castDiff";
import { planPlace } from "../planReview";
import { notesAmongWords } from "@codecast/shared/contracts/passReply";
import { GIST_VERSION, gistSource, needsGist } from "@codecast/shared/contracts/messageGist";

const ROOT = join(import.meta.dir, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const rows = renderGalleryMessages(1_790_000_000_000);
const timeline = rows.map((m) => ({ type: "message" as const, data: m as any, timestamp: m.timestamp }));
const kinds = classifyUserRows(timeline, rows as any, { agentType: "claude_code" });

// Every kind the classifier returns. `true` means the gallery shows it; a
// string says why no message can reach it. The type makes a new kind a compile
// error here until it is placed.
const USER_ROW_KINDS: Record<UserMessageKind["kind"], true | string> = {
  normal: true,
  session_handoff: true,
  command: true,
  bash_input: true,
  bash_output: true,
  interrupt: true,
  background_agent_stopped: true,
  skill_expansion: true,
  task_notification: true,
  task_prompt: "classify returns noise for an empty row before it can test for a task prompt",
  compaction_prompt: true,
  compaction_summary: true,
  plan: true,
  noise: true,
  tool_results_only: true,
  empty: true,
  teammate_events: true,
  continuation: true,
  poll_response: true,
  scheduled_task: true,
  task_wait: true,
  goal_round: true,
  role_brief: true,
  machine_move: true,
  agent_switch: true,
  session_message: true,
  direct_user: true,
  huddle_summary: true,
  chat_wake: true,
  decision_answer: true,
  vault_ready: true,
  session_escalation: true,
};

const assistantText = rows.filter((r) => r.role === "assistant").map((r) => r.content);
const toolNames = new Set(rows.flatMap((r) => r.tool_calls?.map((c) => c.name) ?? []));
const casts = rows.flatMap((r) => r.tool_calls ?? []).map((c) => parseCastCommand(c as any)).filter((c) => !!c);

describe("render gallery", () => {
  test("the gallery ends on a plan that waits on the person, with its real text", () => {
    const exits = rows.flatMap((r) => (r.tool_calls ?? []).filter((c) => c.name === "ExitPlanMode"));
    const newest = exits.at(-1)!;
    const results = new Set(rows.flatMap((r) => (r.tool_results ?? []).map((t) => t.tool_use_id)));
    expect(results.has(newest.id)).toBe(false);
    expect(planPlace(rows, newest.id)).toBe("current");
    const plan = JSON.parse(newest.input).plan as string;
    expect(plan).toContain("| Step | Owner | Done when |");
    expect(plan.split("\n").length).toBeGreaterThan(8);
  });

  test("a commit and its push sit together with no message between them", () => {
    const now = 1_790_000_000_000;
    const { externalEvents, commits } = renderGalleryRecords(now, "u1", "team:t1", "c1");
    const linked = commits.find((c) => "conversation_id" in c)!;
    expect(externalEvents.map((e) => e.kind)).toEqual(["commit", "push", "commit"]);
    const messages = renderGalleryMessages(now);
    const before = messages.filter((m) => m.timestamp < externalEvents[0].created_at);
    expect(before.at(-1)!.content).toContain("Git activity");
    expect(messages[before.length].timestamp).toBeGreaterThan(externalEvents.at(-1)!.created_at);
    expect(linked.timestamp).toBeGreaterThan(externalEvents.at(-1)!.created_at);
    expect(messages[before.length].timestamp).toBeGreaterThan(linked.timestamp);
  });

  test("ids are unique and prefixed, timestamps ascend", () => {
    expect(new Set(rows.map((r) => r._id)).size).toBe(rows.length);
    expect(rows.every((r) => r._id.startsWith("gallery-"))).toBe(true);
    expect(rows.every((r, i) => i === 0 || r.timestamp > rows[i - 1].timestamp)).toBe(true);
  });

  test("shows every user-row kind", () => {
    const seen = new Set([...kinds.values()].map((k) => k.kind));
    const missing = Object.entries(USER_ROW_KINDS).filter(([k, v]) => v === true && !seen.has(k as UserMessageKind["kind"])).map(([k]) => k);
    expect(missing, "add a gallery row of each kind").toEqual([]);
    const unreachable = Object.entries(USER_ROW_KINDS).filter(([k, v]) => v !== true && seen.has(k as UserMessageKind["kind"])).map(([k]) => k);
    expect(unreachable, "these became reachable: mark them true").toEqual([]);
  });

  test("shows passed turns folded, and a pass on its own", () => {
    const timeline = rows.map((r) => ({ type: "message" as const, data: r as any, timestamp: r.timestamp }));
    const counts = [...buildPassRuns(timeline, (id) => kinds.get(id), rows as any).runs.values()].map((r) => r.count);
    expect(counts.some((c) => c > 1) && counts.includes(0)).toBe(true);
  });

  test("shows a working note before and after words for the person", () => {
    expect(assistantText.map((c) => notesAmongWords(c)?.map((p) => p.note).join()).filter(Boolean)).toContain("true,false,true");
  });

  test("shows every fence renderFence draws", () => {
    const src = read("web/lib/fenceRenderers.tsx");
    const body = src.slice(src.indexOf("export function renderFence("), src.indexOf("export function renderPre("));
    const known: Record<string, string> = {
      '"cast-vault"': "cast-vault",
      '"mermaid"': "mermaid",
      LINE_FENCE_LANG,
      VIEW_FENCE_LANG,
      FLOW_FENCE_LANG,
      CONVERSATION_FENCE_LANG,
      tryRenderCanvas: "cast-canvas",
      tryRenderCastDiff: DIFF_FENCE,
    };
    const branches = [...body.matchAll(/language === ([\w"-]+)|(tryRender\w+)\(language/g)].map((m) => m[1] ?? m[2]);
    expect(branches.filter((b) => !(b in known)), "a new fence: add it to the gallery and to `known`").toEqual([]);
    const fences = new Set(assistantText.flatMap((c) => [...c.matchAll(/^(?:```|~~~)([\w-]+)/gm)].map((m) => m[1])));
    expect(Object.values(known).filter((lang) => !fences.has(lang))).toEqual([]);
    // A language nothing claims (a mod's, or a plain code block) and a text fence.
    expect(fences.has("gallery-mod-fence") && fences.has("text") && fences.has("ts")).toBe(true);
  });

  test("calls a tool of every family", () => {
    const src = read("shared/render/toolKinds.ts");
    const families = [...src.matchAll(/const (\w+)_TOOL_IDS = new Set\(\[([\s\S]*?)\]\)/g)].map((m) => ({
      family: m[1],
      names: [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]),
    }));
    expect(families.length).toBeGreaterThan(5);
    expect(families.filter((f) => !f.names.some((name) => toolNames.has(name))).map((f) => f.family)).toEqual([]);
    for (const name of ["apply_patch", "TaskCreate", "TaskUpdate", "TaskList", "SendMessage", "TeamCreate", "Skill", "StructuredOutput"]) {
      expect(toolNames.has(name), name).toBe(true);
    }
  });

  test("runs a cast command of every card", () => {
    const src = read("web/components/conversation/blocks/castBlocks.tsx");
    const config = src.slice(src.indexOf("const getCategoryConfig"), src.indexOf("const config = getCategoryConfig()"));
    const cardCategories = [...config.matchAll(/case "(\w+)":/g)].map((m) => m[1]);
    expect(cardCategories.length).toBeGreaterThan(5);
    const ran = new Set(casts.map((c) => normalizeCastCategory(c!.category)));
    // diff, summary, handoff, context and ask share one card; one of them covers it.
    const shared = new Set(["summary", "handoff", "context", "ask"]);
    expect(cardCategories.filter((c) => !shared.has(c) && !ran.has(c))).toEqual([]);
    // The dedicated cards: a session addressed by send/read, chat, decide, state.
    for (const c of ["send", "read", "chat", "decide", "state", "change"]) expect(ran.has(c), c).toBe(true);
  });

  test("runs every verb of cast change, each on a change the gallery holds", () => {
    const cli = read("cli/src/changeCommand.ts");
    const verbs = [...cli.matchAll(/\.command\("(\w+)/g)].map((m) => m[1]).filter((v) => v !== "change");
    expect(verbs.length).toBeGreaterThan(5);
    const ran = casts.filter((c) => c!.category === "change").map((c) => c!.subcommand);
    expect(verbs.filter((v) => !ran.includes(v))).toEqual([]);
  });

  test("shows every system subtype either app draws", () => {
    const subtypes = new Set(rows.map((r) => r.subtype).filter(Boolean));
    const web = read("web/components/conversation/blocks/systemBlocks.tsx");
    const mobile = read("mobile/app/session/[id].tsx");
    const named = new Set([
      ...[...web.matchAll(/subtype === "(\w+)"/g)].map((m) => m[1]),
      ...[...mobile.matchAll(/message\.subtype === '(\w+)'/g)].map((m) => m[1]),
    ]);
    for (const [name, subtype] of Object.entries({ ANSWER_TOO_LATE_SUBTYPE, CLOUD_AGENT_ACTION_SUBTYPE, DELIVERY_FAILED_SUBTYPE })) {
      if (new RegExp(`subtype === ${name}\\b`).test(web)) named.add(subtype);
    }
    expect([...named].filter((s) => !subtypes.has(s))).toEqual([]);
  });

  test("shows every kind of failure banner", () => {
    const types = read("web/components/conversation/types.ts");
    const block = types.slice(types.indexOf("export type ParsedApiError"), types.indexOf("};", types.indexOf("export type ParsedApiError")));
    const flags = [...block.matchAll(/^\s*(is\w+)\?: boolean/gm)].map((m) => m[1]);
    const parsed = assistantText.map((c) => parseApiErrorContent(c)).filter((e) => !!e) as any[];
    expect(flags.length).toBeGreaterThan(5);
    expect(flags.filter((f) => !parsed.some((e) => e[f]))).toEqual([]);
    expect(parsed.some((e) => e.statusCode >= 500)).toBe(true);
  });

  test("shows the pipeline's objects: edits drawn from their tool cards and from a fence, one carried live, and a pipeline", () => {
    const records = renderGalleryRecords(1_790_000_000_000, "u1", "team:t1", "conv1");
    const calls = rows.flatMap((r) => (r.tool_calls ?? []).filter((c) => c.name === "Bash").map((c) => ({ command: String(JSON.parse(c.input).command), result: rows.flatMap((x) => x.tool_results ?? []).find((t) => t.tool_use_id === c.id)?.content ?? "" })));
    const edits = calls.filter((c) => /^cast flow edit /.test(c.command)).map((c) => editFromOutput(c.result));
    expect(edits.length).toBeGreaterThanOrEqual(2);
    expect(edits.every((e) => !!e?.edit.graph && !!e.diff)).toBe(true);
    // Not shipped: no run of the session carries the tool-card edits.
    for (const e of edits) expect(editRun(e!.edit, records.workflowRuns, 1_790_000_000_000)).toBeNull();
    const fences = assistantText.flatMap((c) => [...c.matchAll(new RegExp("```" + FLOW_FENCE_LANG + "\\n(.*)\\n```", "g"))].map((m) => readFlowFence(m[1]))).filter((r) => r.ok);
    const fenced = fences.map((r) => r.ok && r.spec.edit).find(Boolean);
    expect(fenced && editRun(fenced, records.workflowRuns, 1_790_000_000_000)?._id).toBe(GALLERY_FLOW.editLive);
    const repo = fences.map((r) => r.ok && r.spec.pipeline).find(Boolean);
    expect(repo && records.pipelines.some((p) => p.repository === repo)).toBe(true);
    expect(calls.some((c) => c.command === "cast flow pipeline" && pipelineCommandRepo(c.result, false) === repo)).toBe(true);
  });

  test("shows the flow object: a flow a session defined, its live run with Save, a finished library run", () => {
    const text = rows.map((r) => [r.content, ...(r.tool_calls ?? []).map((c) => c.input), ...(r.tool_results ?? []).map((t) => t.content)].join("\n")).join("\n");
    const records = renderGalleryRecords(1_790_000_000_000, "u1", "team:t1");
    for (const id of [GALLERY_FLOW.liveRun, GALLERY_FLOW.libraryRun, `session-flows/${GALLERY_FLOW.slug}/`]) expect(text).toContain(id);
    const live = records.workflowRuns.find((r) => r._id === GALLERY_FLOW.liveRun)!;
    expect(live.status).toBe("running");
    // Save shows only when the run's graph has a session-flow row in its workspace, unsaved.
    expect(records.sessionFlows.find((f) => f.graph_hash === live.graph_hash && f.workspace === live.workspace)?.saved).toBeNull();
    // The defined graph draws a backbone's slot filled in place.
    const drawn = flowDiagram(pushedFlow(records.workflows[0]));
    expect(drawn.steps.find((s) => s.slot)?.slot?.filled).toBe("generated");
    expect(records.workflowRuns.find((r) => r._id === GALLERY_FLOW.libraryRun)?.workflow_slug).toBe("check");
  });

  test("a long session message and a long trigger each carry a stored summary", () => {
    const gists = renderGalleryRecords(1_790_000_000_000, "u1", "team:t1", "conv1").messageGists;
    const summarized = gists.map((g) => rows.find((r) => r._id === g._id)!.content);
    expect(summarized.filter((c) => c.startsWith("<session-message"))).toHaveLength(2);
    expect(summarized.filter((c) => c.startsWith("<scheduled-task"))).toHaveLength(1);
    expect(summarized.filter((c) => c.startsWith("[Workflow harness"))).toHaveLength(1);
    expect(gists.every((g) => g.version === GIST_VERSION)).toBe(true);
    for (const content of summarized) expect(needsGist(gistSource(content))).toBe(true);
  });
});
