import { describe, expect, test } from "bun:test";
import { limitDoc } from "./docActions";
import { briefTextLines } from "./briefLines";
import { stripAnsi } from "@platform/cli-kit/render";

function server(answer: Record<string, unknown>) {
  const sent: Array<{ path: string; body: Record<string, any> }> = [];
  const post = async (path: string, body: Record<string, any>) => { sent.push({ path, body }); return { title: "Harbor", roles: [], ...answer }; };
  return { sent, post };
}
const ROLES = [{ handle: "harbor", losing: "brief", session: "jxharbo" }];

describe("cast doc limit", () => {
  test("a role that would lose its brief stops the first call: exit 1, the role, and both ways on", async () => {
    const s = server({ limited: false, changed: false, needs_confirmation: true, roles: ROLES });
    const { lines, code } = await limitDoc(s.post, "d1");
    expect(code).toBe(1);
    expect(s.sent).toEqual([{ path: "/cli/docs/limit", body: { id: "d1" } }]);
    expect(lines[0]).toMatch(/^Nothing changed/);
    expect(lines.join("\n")).toContain("@harbor loses its brief (session jxharbo)");
    expect(lines.join("\n")).toContain("cast doc limit d1 --yes");
    expect(lines.join("\n")).toContain("cast doc limit d1 --off");
  });

  test("--yes sends the confirmation, and the first lines say who was cut off and how to undo it", async () => {
    const s = server({ limited: true, changed: true, roles: ROLES, link_off: true });
    const { lines, code } = await limitDoc(s.post, "d1", { yes: true });
    expect(s.sent[0].body).toEqual({ id: "d1", confirm: true });
    expect(code).toBe(0);
    expect(lines[0]).toContain("cast doc limit d1 --off");
    expect(lines.slice(1, 3).join("\n")).toContain("@harbor loses its brief");
    expect(lines.join("\n")).toMatch(/named readers included/);
    expect(lines.join("\n")).toMatch(/share link is off for good/);
  });

  test("names the decisions it is attached to, in both answers, and asks for no --yes over them", async () => {
    const done = await limitDoc(server({ limited: true, changed: true, decisions: ["sd-7", "sd-8"] }).post, "d1");
    expect(done.code).toBe(0);
    expect(done.lines.join("\n")).toMatch(/Attached to sd-7, sd-8\. Those decisions may hold text copied from it.*That text stays/);
    const asked = await limitDoc(server({ limited: false, changed: false, needs_confirmation: true, roles: ROLES, decisions: ["sd-7"] }).post, "d1");
    expect(asked.lines.join("\n")).toMatch(/Attached to sd-7\. That decision may hold/);
    expect((await limitDoc(server({ limited: true, changed: true }).post, "d1")).lines.join("\n")).not.toContain("Attached to");
  });

  test("names the plans and pages it stands on, and which pages go on showing it", async () => {
    const out = (await limitDoc(server({ limited: true, changed: true, plans: ["pl-1", "pl-2"], public_plans: ["pl-2"], pages: ["woodpage"], decision_pages: ["cardpage", "cardtwo"], pages_unread: true }).post, "d1")).lines.join("\n");
    expect(out).toMatch(/The document of pl-1, pl-2\. Those plans' title and goal may be copied from it\. They stay/);
    expect(out).toMatch(/pl-1: its page isn't public\n {2}pl-2: its page is public, so anyone with the link reads them/);
    expect(out).toContain("Messages in shared sessions may still hold its text.");
    expect(out).toMatch(/This page stops showing its cells, to you as well: woodpage/);
    expect(out).toMatch(/These pages of decisions go on showing the cells they had: cardpage, cardtwo/);
    expect(out).toMatch(/more pages with sheets than were looked at/);
  });

  test("--off says what comes back and what does not", async () => {
    const s = server({ limited: false, changed: true, opened_for: "team" });
    const { lines } = await limitDoc(s.post, "d1", { off: true });
    expect(s.sent[0].body).toEqual({ id: "d1", off: true });
    expect(lines.join("\n")).toMatch(/open again for the team/);
    expect(lines.join("\n")).toMatch(/readers can open it again\. A share link it had stays off/);
  });

  test("a repeat says nothing changed", async () => {
    expect((await limitDoc(server({ limited: true, changed: false }).post, "d1")).lines[0]).toMatch(/already limited to you\. Nothing changed/);
    expect((await limitDoc(server({ limited: false, changed: false }).post, "d1", { off: true })).lines[0]).toMatch(/isn't limited\. Nothing changed/);
  });
});

describe("cast brief on a brief this account can't open", () => {
  const facts = {
    tasks: { total: 0, open: 0 }, plans: [], usage: { wakes: 0, hands: 0, tokens: 0, caps: {} }, decisions: { open: 0, answered_today: 0 },
    scope: { projects: [], plans: [] }, changed: [], changed_since: 1, hands: [],
  };
  const role = { name: "Harbor", handle: "harbor", status: "active", trust: "decide", reports_to: { kind: "user" }, authority: [], routine: null };
  const text = (over: Record<string, unknown>) => stripAnsi(briefTextLines({ role, facts, charter: "Keeps the pier.", ...over }, 1).join("\n"));

  test("says so, and tells the session to go on without a new one", () => {
    const out = text({ narrative: "This brief is limited to its owner. You can't open it.", brief_closed: true });
    expect(out).toContain("limited to its owner");
    expect(out).toContain("don't write a new one");
    expect(out).not.toContain("no narrative yet");
  });

  test("asks nobody to write goals into it", () => {
    const people = [{ user_id: "u1", name: "Max", has_section: false, goals: [], sessions_changed: [], sessions_total: 0, stalled_high: 0 }];
    const out = (brief_closed: boolean) => text({ narrative: "x", brief_closed, facts: { ...facts, people } });
    expect(out(false)).toContain("write them under");
    expect(out(true)).not.toContain("write them under");
  });

  test("a role with none still gets the invitation to write it", () => {
    expect(text({ narrative: "", brief_closed: false })).toContain("no narrative yet");
  });
});
