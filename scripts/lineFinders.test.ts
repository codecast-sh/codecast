// codecast's declared finders (.codecast/line.toml, line-profile.md LP3) hold
// to their declarations: every finder the profile lists has a producer here,
// and what that producer files carries the declared source, a declared kind,
// and a fingerprint of the declared shape. A finder declared without a
// producer, or a producer that drifts from its declaration, fails here.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseLineProfileText } from "../packages/cli/src/lineProfile";
import { evalSignals, signalArgv } from "../packages/evals/src/signals";
import { LESSON_SIGNAL, lessonFingerprint } from "../packages/convex/convex/lineLearn";
import { promiseSignal } from "../packages/convex/convex/reviewNotes";
import { foldOccurrences, planItem, planReplayIssue, type ItemPlan } from "../packages/convex/convex/lib/ingestGroups";
import { promotionSignal } from "../packages/convex/convex/lib/ingestPayloads";
import { validateIngestBatch } from "../packages/shared/contracts/ingest";
import { groupFingerprint } from "../packages/shared/contracts/signalFingerprint";
import { replayIssues } from "../packages/shared/replay/issues";
import { agentFindingSignal, parseAgentFindings } from "../packages/shared/contracts/agentJudges";
import { signalAddBody } from "../packages/cli/src/signalCommand";

const root = path.join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
const profile = parseLineProfileText(read(".codecast/line.toml"), ".codecast/line.toml").values;

type Filed = { source: string; kind: string; fingerprint: string };

/**
 * The `cast signal add` an agent is told to run (a skill's or a routine's
 * command block), through the CLI's own flag reading, with every <placeholder>
 * filled the way an agent fills it: one token.
 */
function promptedSignal(rel: string): Filed {
  const doc = read(rel);
  const block = doc.slice(doc.indexOf("cast signal add")).split(/\n\s*\n/)[0].replace(/<[^>]*>/g, "x1");
  const flags: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z-]+) ("[^"]*"|\S+)/g)) flags[m[1].replace(/-(\w)/g, (_, c) => c.toUpperCase())] = m[2].replace(/^"|"$/g, "");
  const body = signalAddBody(flags);
  return { source: String(body.source), kind: String(body.kind), fingerprint: String(body.fingerprint) };
}

/**
 * What an sdk source of this name promotes from one batch: each group the
 * batch opens (planItem, or planReplayIssue for a recording's walls), its
 * transitions when new and when it comes back after a resolve
 * (foldOccurrences), and the signal each files (promotionSignal) under the
 * key groupWrite hands the promotion.
 */
function sdkPromotions(name: string, plans: ItemPlan[]): Filed[] {
  const source = { provider: "sdk", name, workspace: "team:t1", fingerprint_prefix: undefined } as any;
  const at = Date.UTC(2026, 11, 20, 12);
  const out: Filed[] = [];
  for (const plan of plans) {
    if (plan.type !== "group") continue;
    const opened = foldOccurrences(null, [plan.occurrence], at);
    const back = foldOccurrences({ ...opened.next!, status: "resolved", resolved_at: at }, [{ ...plan.occurrence, at: at + 60_000 }], at + 60_000);
    const group = { short_id: "eg-1", kind: plan.kind, title: plan.title, culprit: plan.culprit, count: back.next!.count, first_seen: at, last_seen: at + 60_000 };
    for (const t of [...opened.transitions, ...back.transitions]) {
      const signal = promotionSignal(source, group, t.transition, groupFingerprint(source.fingerprint_prefix, plan.kind, plan.fp));
      if (signal) out.push(signal);
    }
  }
  expect(out.map((s) => s.kind).sort()).toContain("regression");
  return out;
}

function sdkErrors(name: string, items: unknown[]): ItemPlan[] {
  const batch = validateIngestBatch({ sdk: { name, version: "1" }, items });
  if (!batch.ok) throw new Error(batch.error);
  return batch.items.map((item) => planItem(item, batch.envelope));
}

/** What each declared finder files, from its real code path. */
const producers: Record<string, () => Filed[]> = {
  "eval-drift": () => {
    const out = evalSignals({ surface: "title", regression: true, gatesFailed: ["lengths"], failingFreezes: ["e22b47f0aa"], summary: [] });
    return out.map((s) => {
      const argv = signalArgv(s);
      return { source: argv[argv.indexOf("--source") + 1], kind: argv[argv.indexOf("--kind") + 1], fingerprint: argv[argv.indexOf("--fingerprint") + 1] };
    });
  },
  lessons: () => {
    // The card's Revise or Drop note (lineLearn), and the weekly harvest the
    // cast-lessons skill files by hand: its command block is what an agent runs.
    expect(read("packages/cli/skills/cast-lessons/SKILL.md")).toMatch(/--project /);
    return [
      { ...LESSON_SIGNAL, fingerprint: lessonFingerprint("ct-7", "add a test") },
      promptedSignal("packages/cli/skills/cast-lessons/SKILL.md"),
    ];
  },
  // The event ingest: a browser error, and a recording's walls (an error, a rage click).
  "web-errors": () =>
    sdkPromotions("codecast-web", [
      ...sdkErrors("codecast-web", [{ type: "error", message: "TypeError: Cannot read properties of undefined (reading 'id')", stack: "at InboxRow (inbox.tsx:42:7)", at: Date.UTC(2026, 11, 20, 12) }]),
      ...replayIssues(
        [
          { t: 0, type: "error", message: "TypeError: x is undefined" },
          ...[0, 1, 2, 3].map((i) => ({ t: 4_000 + i * 150, type: "click" as const, selector: "button.save", label: "Save", x: 10, y: 10 })),
        ] as any,
        "https://codecast.sh/inbox/jx7abc",
      ).map((issue) => planReplayIssue(issue, { external_id: "rec-1", started_at: Date.UTC(2026, 11, 20, 12) })),
    ]),
  // The event ingest: a server error, by its stack and by the key the backend names.
  "backend-errors": () =>
    sdkPromotions(
      "codecast-backend",
      sdkErrors("codecast-backend", [
        { type: "error", message: "Error: push failed", stack: "at sendPush (push.ts:10:3)", at: Date.UTC(2026, 11, 20, 12) },
        { type: "error", message: "InvalidCredentials", fingerprint: "expo-push:InvalidCredentials", at: Date.UTC(2026, 11, 20, 12) },
      ]),
    ),
  // The fix-loop-weekly routine's command, one signal per confirmed regression.
  "fix-loop": () => [promptedSignal("packages/cli/org-templates/line/org/prompts/fix-loop-weekly.md")],
  promises: () => [promiseSignal({ _id: "p57abc", content: "Handle the empty list", file_path: "src/a.ts", line_number: 3, created_at: 0, due_at: 1 } as any, Date.now())],
  // An agent judge's findings on a recording's moment (agentReviews.fileReview), one of each layer.
  "replay-review": () =>
    parseAgentFindings(
      JSON.stringify({
        findings: [
          { what: "The Save button did nothing on the fourth press.", evidence: [{ quote: "click button.save" }], severity: 4, layer: "software" },
          { what: "The empty inbox told the person nothing about what to do next.", evidence: [{ quote: "No sessions" }], severity: 2, layer: "conversation" },
        ],
      }),
    )!.map((f) => agentFindingSignal(f, { judge: "replay-review", judge_version: "v1", moment: "mo-9", subject: "rp-39656" })),
};

/**
 * The declared fingerprint as a pattern: each alternative (comma separated
 * outside the placeholders, a parenthesized note dropped) is literal text
 * with every <placeholder> standing for one non-blank run.
 */
function fingerprintPattern(declared: string): RegExp {
  const alternatives: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of declared.replace(/\([^)]*\)/g, "")) {
    if (ch === "<") depth++;
    if (ch === ">") depth--;
    if (ch === "," && depth === 0) {
      alternatives.push(current.trim());
      current = "";
    } else current += ch;
  }
  alternatives.push(current.trim());
  const one = (alt: string) => alt.split(/<[^>]*>/).map((lit) => lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\S+");
  return new RegExp(`^(?:${alternatives.filter(Boolean).map(one).join("|")})$`);
}

describe("codecast's declared finders", () => {
  test("every declared finder has a producer, and every producer is declared", () => {
    expect((profile.finders ?? []).map((f) => f.id).sort()).toEqual(Object.keys(producers).sort());
  });

  for (const finder of profile.finders ?? []) {
    test(`${finder.id} files what it declares`, () => {
      const filed = producers[finder.id]();
      expect(filed.length).toBeGreaterThan(0);
      const pattern = fingerprintPattern(finder.fingerprint);
      for (const s of filed) {
        expect(s.source).toBe(finder.source);
        if (finder.kind !== "any") expect(finder.kind).toContain(s.kind);
        expect(s.fingerprint).toMatch(pattern);
      }
    });
  }

  test("the declared shape is read the way it is written", () => {
    const p = fingerprintPattern("evals:<surface>:<gate, freeze or separated-worse>");
    expect("evals:title:lengths").toMatch(p);
    expect("evals:title").not.toMatch(p);
    const lessons = fingerprintPattern("lesson:<task>:<note hash> (a card's note), lesson:<rule slug> (cast-lessons)");
    expect("lesson:ct-7:0a1b2c3d").toMatch(lessons);
    expect("lesson:PR-code-4").toMatch(lessons);
    expect("insight:jx7:abc").not.toMatch(lessons);
  });
});
