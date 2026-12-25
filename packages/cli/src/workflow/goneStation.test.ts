// A run paused at a station its flow has since dropped (Union's `land__card__decide`, ct-117625): what its person
// answered is done, once, and never by the old graph.
import { describe, expect, test } from "bun:test";
import { settleGoneStation, type GoneRun } from "./goneStation";
import { parseWorkflowSource } from "./parser";

const CHOICES = [{ key: "S", label: "[S] Ship" }, { key: "R", label: "[R] Revise" }, { key: "D", label: "[D] Drop" }];
const flow = (attrs = `takes="task,branch"`) => parseWorkflowSource(`digraph change {
  graph [label="Change", ${attrs}, machine_owner="@release"]
  start [shape=Mdiamond]
  drive [label="Drive"]
  exit [shape=Msquare]
  start -> drive -> exit
}`);

/** Settles a run against a server that ends it once, and says what was posted, told and started. */
async function settle(over: { row?: Record<string, unknown>; run?: Partial<GoneRun>; runs?: any[] | null; task?: any; started?: { code: number; out: string; err: string }; answer?: string | null; times?: number } = {}) {
  const row: any = { status: "running", current_node_id: "land__card__decide", gate_node_id: "land__card__decide", gate_decision_id: "dec-1", gate_response: "S", gate_choices: CHOICES, runner_device: "dev-1", ...over.row };
  const own = { _id: "run-1", created_at: 1, status: row.status, gate_decision_short_id: "sd-7719", gate_answer: "Ship: the fix goes live", gate_choices: row.gate_choices, ...(over.row?.gate_answer !== undefined ? { gate_answer: over.row.gate_answer } : {}) };
  const seen = { ended: [] as string[], comments: [] as string[], told: [] as Array<{ to: string; text: string }>, started: [] as string[][], posts: [] as Array<{ route: string; body: any }>, order: [] as string[] };
  let live = true;
  const deps = {
    call: async (route: string, body: any) => {
      seen.posts.push({ route, body });
      if (route === "/cli/workflow-runs/list") return over.runs === null ? null : { runs: over.runs ?? [own] };
      if (route === "/cli/work/get") return over.task ?? { status: "in_review" };
      if (route === "/cli/work/list") return { tasks: [] };
      if (route === "/cli/work/create") return { short_id: "ct-9" };
      return {};
    },
    end: async (reason: string) => { if (!live) return false; live = false; seen.ended.push(reason); seen.order.push("end"); return true; },
    answer: async () => over.answer ?? null,
    comment: async (_: string, text: string) => void seen.comments.push(text),
    tell: async (to: string, text: string) => void seen.told.push({ to, text }),
    start: async (args: string[]) => { seen.started.push(args); seen.order.push("start"); return over.started ?? { code: 0, out: `{"run_id":"run-2"}`, err: "" }; },
  };
  const run: GoneRun = { runId: "run-1", row, graph: flow(), flow: "change", taskId: "ct-901", branch: "codecast/x", session: "conv_builder", projectPath: "/repo", runUrl: "https://codecast.test/runs/run-1", ...over.run };
  for (let i = 0; i < (over.times ?? 1); i++) await settleGoneStation(run, deps);
  return seen;
}

describe("a run at a station its flow no longer has", () => {
  test("a Ship ends it and starts one fresh run on the same task and branch, and the task is told of the card", async () => {
    const r = await settle();
    expect(r.order).toEqual(["end", "start"]);
    expect(r.started[0]).toEqual(["flow", "run", "change", "--task", "ct-901", "--branch", "codecast/x", "--device", "here", "--json", "--session", "conv_builder"]);
    expect(r.comments).toHaveLength(1);
    expect(r.comments[0]).toContain("sd-7719 was answered: Ship: the fix goes live");
    expect(r.comments[0]).toContain("https://codecast.test/runs/run-2");
    expect(r.told).toEqual([]);
  });

  test("resumed twice, it starts one run and comments once", async () => {
    const r = await settle({ times: 2 });
    expect(r.started).toHaveLength(1);
    expect(r.comments).toHaveLength(1);
  });

  test("a newer run of the task, live or ended, is left to it", async () => {
    for (const status of ["running", "failed"]) {
      const r = await settle({ runs: [{ _id: "run-9", created_at: 5, status }, { _id: "run-1", created_at: 1, gate_decision_short_id: "sd-7719" }] });
      expect(r.started).toEqual([]);
      expect(r.ended).toHaveLength(1);
      expect(r.comments).toHaveLength(1);
      expect(r.comments[0]).toContain("runs/run-9");
    }
  });

  test.each([["R", "Revise: tighten the note"], ["D", "Drop: nothing ships"], ["R: say it shorter", "Revise"], ["(in their own words) Ship is not what I want here", null], ["No: leave it as it is", "No: leave it as it is"]])("%s never starts a landing: the run ends and the builder hears it", async (gate_response, gate_answer) => {
    const r = await settle({ row: { gate_response, gate_answer } });
    expect(r.started).toEqual([]);
    expect(r.ended).toHaveLength(1);
    expect(r.ended[0]).toStartWith("Not merged: sd-7719 was answered");
    expect(r.told).toHaveLength(1);
    expect(r.told[0].to).toBe("conv_builder");
    expect(r.comments).toHaveLength(1);
    expect(r.posts).toContainEqual({ route: "/cli/work/update", body: { short_id: "ct-901", status: "open" } });
  });

  // sd-7416's options and sd-7249's: the presenter's words matched no edge of the gate, so the answer is the words.
  test("an option that names no edge is read by its own words", async () => {
    const loose = [{ key: "", label: "Ship" }, { key: "R", label: "[R] Revise" }, { key: "", label: "Yes, ship it" }, { key: "", label: "No" }];
    expect((await settle({ row: { gate_choices: loose, gate_response: "Ship", gate_answer: "Ship" } })).started).toHaveLength(1);
    expect((await settle({ row: { gate_choices: loose, gate_response: "No", gate_answer: "No" } })).started).toEqual([]);
    // No server check counts this one as a yes to merging, so it lands nothing here either, and the builder is told.
    const said = await settle({ row: { gate_choices: loose, gate_response: "Yes, ship it", gate_answer: "Yes, ship it" } });
    expect([said.started, said.told.length]).toEqual([[], 1]);
  });

  test("a note beside a Revise reaches the builder", async () => {
    const r = await settle({ row: { gate_response: "R: say it shorter", gate_answer: "Revise" } });
    expect(r.told[0].text).toContain("Revise (their note: say it shorter)");
  });

  test("its card is still open: it waits for the answer, then does it; a run that ends first is left alone", async () => {
    const open = { status: "paused", gate_response: null };
    expect((await settle({ row: open, answer: "S" })).started).toHaveLength(1);
    expect((await settle({ row: open, answer: "D" })).started).toEqual([]);
    const over = await settle({ row: open, answer: null });
    expect([over.ended, over.comments, over.started]).toEqual([[], [], []]);
  });

  // The server keeps a card's answer on the run after it goes on: Revise goes to the builder, then back to landing.
  test("past its card, a Revise that was made is spent, and a Ship is still the approval the fresh run carries", async () => {
    for (const [gate_response, gate_answer, named] of [["R: say it shorter", "Revise", false], ["S", "Ship", true]] as const) {
      const r = await settle({ row: { current_node_id: "land__checks", gate_response, gate_answer } });
      expect([r.started.length, r.told.length]).toEqual([1, 0]);
      expect(r.comments[0].includes("sd-7719 was answered: Ship")).toBe(named);
    }
  });

  test("a Drop on its way out, and a Revise its builder is still making, start nothing", async () => {
    const choices = [CHOICES[0], { ...CHOICES[1], target: "revise_brief" }, CHOICES[2]];
    for (const row of [
      { current_node_id: "land__dropped", gate_response: "D", gate_answer: "Drop" },
      { current_node_id: "revise_brief", gate_response: "R", gate_answer: "Revise", gate_choices: choices },
      { current_node_id: "revise", gate_response: "R", gate_answer: "Revise", waiting_on_session: { node_id: "revise" } },
    ]) {
      const r = await settle({ row });
      expect([r.started.length, r.told.length]).toEqual([0, 1]);
    }
  });

  // Own words, and an option that names no edge, send the run back to the station that presents the card.
  test("words that chose no option still stand while the presenting station answers them: nothing starts, and the builder hears them", async () => {
    for (const [gate_response, gate_answer, heard] of [["(in their own words) do not ship this, the note is wrong", null, "do not ship this, the note is wrong"], ["Hold off", "Hold off", "Hold off"],
      // sd-7416's options carry no key, so its Revise takes no edge either.
      ["Revise", "Revise", "Revise"], ["(in their own words) the wording on step 2 is wrong", "Revise", "the wording on step 2 is wrong"]] as const) {
      const keyless = gate_answer === "Revise" ? { gate_choices: ["Revise", "Ship", "No"].map((label) => ({ key: "", label })) } : {};
      const r = await settle({ row: { current_node_id: "land__card__present", gate_response, gate_answer, ...keyless } });
      expect(r.started).toEqual([]);
      expect(r.told[0].text).toContain(heard);
      expect(r.comments[0]).toContain(heard);
    }
  });

  test("a trial's open card, which has no decision of its own, is waited for too", async () => {
    const r = await settle({ row: { status: "paused", gate_decision_id: null, gate_card: "tc-4", gate_response: null }, answer: null });
    expect([r.ended, r.started]).toEqual([[], []]);
  });

  test("a card taken back, or a station that was no gate, starts a fresh run and names no answer", async () => {
    for (const o of [{ row: { status: "paused", gate_response: null }, answer: "" }, { row: { current_node_id: "land__checks", gate_node_id: null, gate_decision_id: null, gate_response: null, gate_answer: null } }]) {
      const r = await settle(o);
      expect(r.started).toHaveLength(1);
      expect(r.comments[0]).not.toContain("answered");
    }
  });

  test("no branch, or a start that failed: the starting session and the flow's machine owner both hear it", async () => {
    for (const o of [{ run: { branch: undefined } }, { started: { code: 1, out: "", err: "No branch codecast/x here or on origin" } }]) {
      const r = await settle(o);
      expect(r.ended).toEqual(["cannot resume on this machine: the run stands at land__card__decide, which this graph does not have"]);
      expect(r.told.map((t) => t.to)).toEqual(["conv_builder"]);
      expect(r.told[0].text).toContain("nothing landed though sd-7719 was answered");
      expect(r.posts.find((p) => p.route === "/cli/work/create")?.body).toMatchObject({ assignee: "@release" });
    }
  });

  test("no task: ended, and both still hear it", async () => {
    const r = await settle({ run: { taskId: undefined }, row: { workspace: "team:team1" } });
    expect(r.started).toEqual([]);
    expect(r.told).toHaveLength(1);
    // In the run's team: the folder alone names none on most machines, where @release is nobody (ct-117630).
    expect(r.posts.find((p) => p.route === "/cli/work/create")?.body).toMatchObject({ assignee: "@release", workspace: "team", team_id: "team1" });
    expect(r.posts.some((p) => p.route === "/cli/work/dep")).toBe(false);
  });

  test("a closed problem gets no run, and stays closed", async () => {
    const r = await settle({ task: { status: "done" } });
    expect([r.started, r.comments, r.told]).toEqual([[], [], []]);
    expect(r.ended).toHaveLength(1);
    expect(r.posts.some((p) => p.route === "/cli/work/update")).toBe(false);
  });

  test("the task's runs cannot be read: nothing is ended, so the next sweep can try again", async () => {
    const r = await settle({ runs: null });
    expect([r.ended, r.started]).toEqual([[], []]);
  });

  test("a private run routed to a team has its stop filed in its owner's own workspace, not where the team reads it", async () => {
    const r = await settle({ run: { taskId: undefined }, row: { workspace: "user:u1", team_id: "team1" } });
    for (const route of ["/cli/work/list", "/cli/work/create"]) {
      const body = r.posts.find((p) => p.route === route)?.body;
      expect(body).toMatchObject({ workspace: "personal" });
      expect(body).not.toHaveProperty("team_id");
    }
  });

  test("a run nobody asked for stays nobody's, in its own team", async () => {
    const r = await settle({ row: { no_subject: true, team_id: "team1" } });
    expect(r.started[0].slice(-3)).toEqual(["--team", "team1", "--no-subject"]);
  });
});
