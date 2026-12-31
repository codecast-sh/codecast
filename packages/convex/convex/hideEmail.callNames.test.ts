// #602 round 8. A call's names leave the server by one door (lib/callSpeakers). Every query that prints one is run with the
// person's address shown, hidden, and turned hidden after the call was made, over the ways a name can hold an address.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { insertRoomRow, relayLineToFeeds } from "./callChat";
import { readSaid } from "./orgSaid";
import { pagesInProcess, readAllPages } from "./orgInputPages";

setDefaultTimeout(60_000);
const ALT = "mia.alt@example.dev";
const OLA = "ola.alt@example.dev";
const NOW = Date.now();
const SHARE = "share-callnames";

// What a client, a bot or an older recorder may have written as a name, and what it reads as once its person hides.
const NAMES: Array<[string, string, boolean]> = [
  ["bracket", `<${MIA}>`, true],
  ["capital letters and a full stop", `${MIA.toUpperCase()}.`, true],
  ["other text around it", `Mia from sales ${MIA}`, true],
  ["several addresses", `bob@example.dev, ${MIA}`, true],
  ["an alternate address", `Mia (${ALT})`, true],
  ["a zero-width character in it", `mia\u200b.cole@example.dev`, true],
  ["full-width letters", "ｍｉａ.ｃｏｌｅ＠example.dev", true],
  ["a name", "Mia", false],
  ["an address of someone who hides nothing", "other.person@example.dev", false],
  ["a longer local part ending in hers", `x${MIA}`, false],
  ["a dotted local part ending in hers", `x.${MIA}`, false],
  ["a longer domain starting with hers", `${MIA}.au`, false],
  ["a domain that goes on in the same word", `${MIA}x`, false],
  ["a full stop after it", `Mail ${MIA}. Thanks`, true],
  ["a comma after it", `${MIA}, thanks`, true],
  ["an exclamation mark after it", `${MIA}!`, true],
  ["a question mark after it", `${MIA}?`, true],
  ["emphasis around it", `**${MIA}**`, true],
  ["underscores around it", `_${MIA}_`, true],
  ["an underscore in front of it", `_${MIA}`, true],
  ["an equals sign in front of it", `=${MIA}`, true],
];

async function seed(hide: boolean, over: { speakers?: boolean } = {}) {
  const w: any = await hideWorld(hide);
  await w.t.run(async (c: any) => {
    await c.db.patch(w.mia, { alternate_emails: [ALT] });
    await c.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true } });
  });
  const token = "tok-callnames";
  await w.t.run(async (c: any) => c.db.insert("api_tokens", { user_id: w.max, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 } as any));
  const speakers = over.speakers ? [{ key: "spk:0", user_id: w.mia, name: ALT, source: "person" }] : undefined;
  const id = await w.t.run(async (c: any) => {
    const t = await c.db.insert("transcripts", {
      room_key: "rec:abcdefgh-7001", team_id: w.team, started_by: w.mia, status: "ended", started_at: NOW, ended_at: NOW + 9_000, routes: [], last_seq: NAMES.length + 2, rec_shared: true,
      short_id: "cl-77", share_token: SHARE, summary_status: "done", summary: "done",
      participants: [{ id: String(w.mia), name: `Mia (${MIA})` }, ...NAMES.map(([, name], i) => ({ id: `dev-${i}`, name }))],
      ...(speakers ? { speakers } : {}),
    } as any);
    let seq = 0;
    for (const [i, [, name]] of NAMES.entries()) await c.db.insert("transcript_segments", { transcript_id: t, seq: ++seq, speaker_id: `dev-${i}`, speaker_name: name, text: `needle ${i}`, t0: seq, t1: seq + 1 });
    await c.db.insert("transcript_segments", { transcript_id: t, seq: ++seq, speaker_id: "mic", speaker_name: MIA, text: "needle mic", t0: seq, t1: seq + 1 });
    if (speakers) await c.db.insert("transcript_segments", { transcript_id: t, seq: ++seq, speaker_id: "spk:0", speaker_name: "Speaker 1", text: "needle voice", t0: seq, t1: seq + 1 });
    return t;
  });
  return { w, id, token, last: NAMES.length + 1 + (speakers ? 1 : 0) };
}

/** Every name each reader of a call is given, by the way it reads. */
async function reads(s: Awaited<ReturnType<typeof seed>>) {
  const { w, id, token } = s;
  const viewer = w.as(w.max);
  const web: any = await viewer.query(api.transcripts.webGetCall, { transcript_id: id });
  const summary: any = await w.t.query(internal.transcripts.getForSummary, { transcript_id: id });
  const shared: any = await w.t.query(api.publicShare.getSharedCall, { share_token: SHARE });
  const excerpt: any = await viewer.query(api.transcripts.webGetCallRef, { ref: "cl-77", from_seq: 1, to_seq: s.last });
  const cli: any = await w.t.query(api.transcripts.cliGetCall, { api_token: token, transcript_id: "cl-77" });
  const found: any[] = await viewer.query(api.transcripts.webSearchCalls, { q: "needle" });
  const said: any = await w.t.run(async (c: any) => {
    const { rows } = await readAllPages(pagesInProcess(c, { userId: w.max, teamId: w.team }), { table: "said_calls", since: 0 }, 40);
    return readSaid(c, w.max, w.team, rows.map((r) => r._id), [], []);
  });
  const names = (rows: any[], key = "speaker_name") => rows.map((r) => r[key]);
  return {
    web: { lines: names(web.segments), roster: names(web.participants, "name"), voices: names(web.speakers, "name"), speaker_names: Object.values(web.speaker_names) },
    summary: { lines: names(summary.lines, "speaker"), roster: names(summary.participants, "name") },
    shared: { lines: names(shared.segments), roster: names(shared.participants, "name") },
    excerpt: { lines: names(excerpt.turns.segments), roster: names(excerpt.participants, "name") },
    cli: { lines: names(cli.segments), roster: names(cli.participants, "name") },
    found: found.flatMap((f) => names(f.lines)),
    said: { roster: said.calls.flatMap((c: any) => c.participants) },
  };
}

const WORDS = (hide: boolean) => [
  ...NAMES.map(([, name, hiddenOnes]) => (hide && hiddenOnes ? "Teammate" : name)),
  hide ? "Teammate" : MIA,
];

describe("the names on a call, through every query that prints one", () => {
  for (const hide of [false, true]) {
    test(`every reader is given ${hide ? "the neutral word for an address she hides" : "the name as it was written, hiding nothing"}`, async () => {
      const r = await reads(await seed(hide));
      const lines = WORDS(hide);
      expect(r.web.lines).toEqual(lines);
      expect(r.summary.lines).toEqual(lines);
      expect(r.shared.lines).toEqual(lines);
      expect(r.excerpt.lines).toEqual(lines);
      expect(r.cli.lines).toEqual(lines);
      expect(r.found).toEqual(lines.slice(0, 3));
      const roster = [hide ? "Teammate" : `Mia (${MIA})`, ...NAMES.map(([, name, h]) => (hide && h ? "Teammate" : name))];
      for (const read of [r.web.roster, r.summary.roster, r.shared.roster, r.excerpt.roster, r.cli.roster, r.said.roster]) expect(read).toEqual(roster);
    });
  }

  test("a voice assigned to her reads as the neutral word, in the lines, the voices, the roster and the summary", async () => {
    for (const hide of [false, true]) {
      const r = await reads(await seed(hide, { speakers: true }));
      const voice = hide ? "Teammate" : ALT;
      expect(r.web.lines.at(-1)).toBe("Speaker 1");
      expect(r.web.voices).toEqual([voice]);
      expect(r.summary.lines.at(-1)).toBe(voice);
      expect(r.shared.lines.at(-1)).toBe(voice);
      expect(r.cli.lines.at(-1)).toBe(voice);
    }
  });

  test("hiding turned on after the call was made reads the same as a call made while hiding", async () => {
    const before = await seed(false);
    await before.w.t.run((c: any) => c.db.patch(before.w.mia, { hide_email: true }));
    expect(await reads(before)).toEqual(await reads(await seed(true)));
  });

  test("no query gives out her address, or the part before it, in any of its answers", async () => {
    const r = await reads(await seed(true, { speakers: true }));
    // Another address that holds hers (`xmia.cole@`, `x.mia.cole@`, `mia.cole@example.dev.au`, `...devx`) is not hers.
    const others = JSON.stringify(r).replace(/x\.?mia\.cole@example\.dev|mia\.cole@example\.dev(?:\.au|x)/gi, "");
    expect(others).not.toMatch(/mia\.cole|mia\.alt/i);
  });
});

describe("a person who is on no list but the call's own ids", () => {
  // Ola hides, is on another team, and is known to the call only by her id (in its roster, as the voice of an entry, or as the
  // key of a line) while the name is her alternate address, which no index finds. Each half of the list of who hides finds her.
  const run = async (hide: boolean, where: "roster" | "voices" | "lines") => {
    const w: any = await hideWorld(false);
    const ola = await w.t.run((c: any) => c.db.insert("users", { email: "ola@example.dev", alternate_emails: [OLA], ...(hide ? { hide_email: true } : {}) } as any));
    await w.t.run((c: any) => c.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true } }));
    const id = await w.t.run(async (c: any) => {
      const t = await c.db.insert("transcripts", {
        room_key: "rec:abcdefgh-7002", team_id: w.team, started_by: w.max, status: "ended", started_at: NOW, ended_at: NOW + 5_000, routes: [], last_seq: 1, rec_shared: true,
        short_id: "cl-78", participants: where === "roster" ? [{ id: String(ola), name: OLA }] : [],
        ...(where === "voices" ? { speakers: [{ key: "spk:0", user_id: ola, name: OLA, source: "person" }] } : {}),
      } as any);
      await c.db.insert("transcript_segments", { transcript_id: t, seq: 1, speaker_id: where === "lines" ? String(ola) : "spk:0", speaker_name: where === "lines" ? OLA : "Speaker 1", text: "hello", t0: 0, t1: 1 });
      return t;
    });
    const web: any = await w.as(w.max).query(api.transcripts.webGetCall, { transcript_id: id });
    const summary: any = await w.t.query(internal.transcripts.getForSummary, { transcript_id: id });
    return { line: summary.lines[0].speaker, roster: summary.participants.map((p: any) => p.name), voices: (web.speakers ?? []).map((x: any) => x.name) };
  };
  for (const where of ["roster", "voices", "lines"] as const) {
    test(`named only in the call's ${where}, she reads as the neutral word while she hides, and as written otherwise`, async () => {
      const shown = { line: where === "lines" ? OLA : where === "voices" ? OLA : "Speaker 1", roster: where === "roster" ? [OLA] : [], voices: where === "voices" ? [OLA] : [] };
      const hidden = { line: where === "roster" ? "Speaker 1" : "Teammate", roster: where === "roster" ? ["Teammate"] : [], voices: where === "voices" ? ["Teammate"] : [] };
      expect(await run(true, where)).toEqual(hidden);
      expect(await run(false, where)).toEqual(shown);
    });
  }
});

describe("a teammate's name that is an address she hides", () => {
  test("a voice assigned to someone whose name is her alternate address reads as the neutral word, in the roster and the line", async () => {
    for (const hide of [false, true]) {
      const w: any = await hideWorld(hide);
      await w.t.run((c: any) => c.db.patch(w.mia, { alternate_emails: [ALT] }));
      await w.t.run((c: any) => c.db.patch(w.max, { name: ALT }));
      await w.t.run((c: any) => c.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true } }));
      const id = await w.t.run(async (c: any) => {
        const t = await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7008", team_id: w.team, started_by: w.ada, status: "ended", started_at: NOW, ended_at: NOW + 5_000, routes: [], last_seq: 1, rec_shared: true, short_id: "cl-82", participants: [], speakers: [{ key: "spk:0", user_id: w.max, source: "person" }] } as any);
        await c.db.insert("transcript_segments", { transcript_id: t, seq: 1, speaker_id: "spk:0", speaker_name: "Speaker 1", text: "hello", t0: 0, t1: 1 });
        return t;
      });
      const web: any = await w.as(w.ada).query(api.transcripts.webGetCall, { transcript_id: id });
      const summary: any = await w.t.query(internal.transcripts.getForSummary, { transcript_id: id });
      expect([Object.values(web.speaker_names), summary.lines[0].speaker]).toEqual(hide ? [["Teammate"], "Teammate"] : [[ALT], ALT]);
    }
  });
});

describe("the names a call stores", () => {
  const write = async (hide: boolean, who: "mia" | "max", name: string, speaker_id?: string) => {
    const w: any = await hideWorld(hide);
    await w.t.run((c: any) => c.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true } }));
    await w.t.run((c: any) => c.db.patch(w.mia, { alternate_emails: [ALT] }));
    const id = await w.t.run((c: any) => c.db.insert("transcripts", { room_key: "rec:abcdefgh-7003", team_id: w.team, started_by: w[who], status: "live", started_at: NOW, routes: [], last_seq: 0, participants: [] } as any));
    await w.as(w[who]).mutation(api.transcripts.appendSegments, { transcript_id: id, segments: [{ speaker_id: speaker_id ?? String(w[who]), speaker_name: name, text: "hello", t0: 0, t1: 5 }] });
    return (await w.t.run(async (c: any) => (await c.db.query("transcript_segments").collect()).map((s: any) => s.speaker_name))) as string[];
  };
  test("a person who hides nothing is stored under the name they sent, as it was before the setting", async () => {
    expect(await write(false, "max", "x")).toEqual(["x"]);
    expect(await write(false, "mia", MIA)).toEqual([MIA]);
  });
  test("a person who hides is stored under their own name, whatever they sent", async () => {
    expect(await write(true, "mia", "x")).toEqual(["Teammate"]);
    expect(await write(true, "mia", MIA)).toEqual(["Teammate"]);
  });
  test("an address she hides is not stored under a device's key either, while another name is stored as sent", async () => {
    expect(await write(true, "max", `Mia <${MIA}>`, "mic")).toEqual(["Teammate"]);
    expect(await write(true, "max", ALT, "mic")).toEqual(["Teammate"]);
    expect(await write(true, "max", "Pat", "mic")).toEqual(["Pat"]);
    expect(await write(false, "max", MIA, "mic")).toEqual([MIA]);
  });
});

describe("a call of another team, and a priority's source", () => {
  test("a call whose team she is not on is found by the address a name holds", async () => {
    for (const hide of [false, true]) {
      const w: any = await hideWorld(hide);
      await w.t.run((c: any) => c.db.patch(w.other, { features: { calls: true, org: true, transcripts: true, line: true } }));
      const id = await w.t.run(async (c: any) => {
        const t = await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7004", team_id: w.other, started_by: w.out, status: "ended", started_at: NOW, routes: [], last_seq: 1, rec_shared: true, participants: [{ id: "guest-1", name: `Mia ${MIA}` }] } as any);
        await c.db.insert("transcript_segments", { transcript_id: t, seq: 1, speaker_id: "mic", speaker_name: MIA, text: "hello", t0: 0, t1: 1 });
        return t;
      });
      const web: any = await w.as(w.out).query(api.transcripts.webGetCall, { transcript_id: id });
      expect([web.segments[0].speaker_name, web.participants[0].name]).toEqual(hide ? ["Teammate", "Teammate"] : [MIA, `Mia ${MIA}`]);
    }
  });

  test("who said a call's words, in a priority's sources, reads the neutral word while she hides", async () => {
    for (const hide of [false, true]) {
      const w: any = await hideWorld(hide);
      await w.t.run(async (c: any) => {
        await c.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true } });
        const t = await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7005", team_id: w.team, started_by: w.mia, status: "ended", started_at: NOW, routes: [], last_seq: 1, rec_shared: true, short_id: "cl-79", participants: [] } as any);
        await c.db.insert("transcript_segments", { transcript_id: t, seq: 1, speaker_id: "mic", speaker_name: MIA, text: "hello", t0: 0, t1: 1 });
        const project = await c.db.insert("projects", { user_id: w.ada, team_id: w.team, workspace: `team:${w.team}`, title: "Callers", status: "active", created_at: 1, updated_at: 1 } as any);
        const citations = [{ kind: "call", ref: "cl-79:1", quote: "hello", when: "2026-12-01" }];
        await c.db.insert("project_expectations", { project_id: project, user_id: w.ada, team_id: w.team, workspace: `team:${w.team}`, version: 1, prefix: "CA", next_n: 2, items: [{ id: "CA-1", part: "Calls", text: "Say hello.", status: "active", citations, added_in: 1 }], summary: "s", how: "person", created_at: 1 } as any);
      });
      const project = await w.t.run(async (c: any) => (await c.db.query("projects").first())._id);
      const tab: any = await w.as(w.max).query(api.expectations.forProject, { project_id: project });
      expect(tab.sources["call:cl-79:1"].who).toBe(hide ? "Teammate" : MIA);
    }
  });

  test("who said a line, in what a priority's listener reads of a call, reads the neutral word while she hides", async () => {
    for (const hide of [false, true]) {
      const w: any = await hideWorld(hide);
      const id = await w.t.run(async (c: any) => {
        await c.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true, priorities: true } });
        await c.db.patch(w.max, { experiments: ["priority_sessions"] });
        const t = await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7006", team_id: w.team, started_by: w.max, status: "ended", started_at: NOW, routes: [], last_seq: 1, rec_shared: true, short_id: "cl-80", participants: [] } as any);
        await c.db.insert("transcript_segments", { transcript_id: t, seq: 1, speaker_id: "mic", speaker_name: MIA, text: "hello", t0: 0, t1: 1 });
        return t;
      });
      const gate: any = await w.t.query(internal.priorityListener.listenInputs, { user_id: w.max, transcript_id: id });
      expect(gate.on).toBe(true);
      expect(gate.input.lines.map((l: any) => l.speaker)).toEqual([hide ? "Teammate" : MIA]);
    }
  });

  test("the live line's call names its people without her address while she hides", async () => {
    for (const hide of [false, true]) {
      const w: any = await hideWorld(hide);
      await w.t.run(async (c: any) => {
        await c.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true, priorities: true } });
        await c.db.patch(w.max, { experiments: ["priority_sessions"] });
        await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7007", team_id: w.team, started_by: w.max, status: "ended", started_at: Date.now() - 60_000, ended_at: Date.now() - 30_000, routes: [], last_seq: 1, rec_shared: true, short_id: "cl-81", summary_status: "done", summary: "s", participants: [{ id: String(w.max), name: "Max" }, { id: "dev-1", name: `Mia ${MIA}` }] } as any);
      });
      const line: any = await w.as(w.max).query(api.priorities.callLine, {});
      expect(line.call.participants.map((p: any) => p.name)).toEqual(["Max", hide ? "Teammate" : `Mia ${MIA}`]);
    }
  });
});

describe("a meeting's chat line", () => {
  test("a name the meeting showed is kept as it was, unless it is an address of a person who hides theirs", async () => {
    for (const hide of [false, true]) {
      const w: any = await hideWorld(hide);
      const out = await w.t.run(async (c: any) => {
        const t = await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7009", team_id: w.team, started_by: w.max, status: "live", started_at: NOW, routes: [], last_seq: 0, participants: [] } as any);
        const conversation_id = await c.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "feed-s", short_id: "feedsess", started_at: 1, updated_at: 1, message_count: 0, is_private: false, status: "active", agent_type: "claude_code" } as any);
        await c.db.insert("call_agent_feeds", { conversation_id, transcript_id: t, room_key: "rec:abcdefgh-7009", team_id: w.team, added_by: w.max } as any);
        const named: string[] = [];
        for (const name of [MIA, "Pat"]) {
          const id = await insertRoomRow(c, { room_key: "rec:abcdefgh-7009", team_id: w.team, user_id: w.max, text: "hi", transcript_id: t, author_name: name } as any);
          named.push((await c.db.get(id)).author_name);
          await relayLineToFeeds(c, t, name, "hi");
        }
        const jobs = (await c.db.system.query("_scheduled_functions").collect()).map((j: any) => j.args?.[0]?.body as string);
        return { named, jobs };
      });
      expect(out.named).toEqual([hide ? "Teammate" : MIA, "Pat"]);
      expect(out.jobs.map((b: string) => b.includes(MIA))).toEqual([!hide, false]);
    }
  });
});
