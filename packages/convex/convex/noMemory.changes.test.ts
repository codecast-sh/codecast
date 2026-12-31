import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { REPO, makeWorld } from "./codeChanges.testkit";

// A change's page names its sessions, what the stations of its runs said and the card one of them opened. An agent is not
// told of a session without memory there (the person is), and a session without memory is told of none.

const QUIET = "Quiet fix", OPEN = "Ordinary fix", SAID = "What the station said", ASKED = "Ship the quiet one?";

async function world(cardFrom: "quiet" | "open" = "quiet") {
  const w = await makeWorld();
  const quiet = await w.session(w.ann, { title: QUIET, no_memory: true });
  const open = await w.session(w.ann, { title: OPEN });
  const id = await w.run((db) => db.insert("code_changes", {
    short_id: "chg-1", user_id: w.ann, team_id: w.team, workspace: w.teamKey, repository: REPO, title: "Totals", title_source: "person", writer_conversation_id: quiet, asked_by_conversation_id: open, created_at: 1, updated_at: 1,
  }));
  await w.flowRun(w.ann, { change_id: id, spawner_conversation_id: quiet, node_statuses: [{ node_id: "build", status: "completed", session_id: "s-station", result_preview: SAID }] });
  await w.run(async (db) => {
    for (const conversation_id of [quiet, open]) await db.insert("code_change_writers", { change_id: id, conversation_id, workspace: w.teamKey, paths: ["src/x.ts"], path_count: 1, created_at: 1 });
    await db.insert("session_decisions", { user_id: w.ann, conversation_id: cardFrom === "quiet" ? quiet : open, session_id: "s-1", change_id: id, short_id: "sd-1", question: ASKED, options: [{ label: "Ship" }], status: "pending", blocking: true, created_at: 1 });
  });
  const page = async (asks: { agent_read?: boolean; no_memory?: boolean } = {}) => (await w.t.query(api.codeChanges.getFromCli, { api_token: w.tokenOf(w.ann), change: "chg-1", ...asks })) as any;
  return { ...w, page };
}
const said = (page: any) => page.runs[0].node_statuses[0].result_preview;

describe("a change tells an agent only of the sessions it may know", () => {
  test("the person reads all of it", async () => {
    const page = await (await world()).page();
    expect([page.writer.title, page.asked_by.title, page.writers.map((s: any) => s.title).sort(), said(page), page.decision.question]).toEqual([QUIET, OPEN, [OPEN, QUIET], SAID, ASKED]);
  });

  test("an agent reads the change without the session that ran without memory, what its stations said and its card", async () => {
    const page = await (await world()).page({ agent_read: true });
    expect(page).toMatchObject({ title: "Totals", writer: { private: true }, asked_by: { title: OPEN }, decision: { private: true } });
    expect(said(page)).toBeUndefined();
    const text = JSON.stringify(page);
    for (const word of [QUIET, SAID, ASKED]) expect(text).not.toContain(word);
  });

  test("the card of an ordinary session stays for an agent", async () => {
    expect((await (await world("open")).page({ agent_read: true })).decision.question).toBe(ASKED);
  });

  test("a session without memory reads the change and no session of it", async () => {
    const page = await (await world("open")).page({ no_memory: true });
    expect(page).toMatchObject({ title: "Totals", writer: { private: true }, asked_by: { private: true }, decision: { private: true } });
    const text = JSON.stringify(page);
    for (const word of [QUIET, OPEN, SAID, ASKED]) expect(text).not.toContain(word);
  });
});
