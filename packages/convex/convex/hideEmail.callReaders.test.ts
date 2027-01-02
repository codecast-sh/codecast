// #602 round 9. One call that holds her address everywhere it can be stored (roster, voices, lines, chat lines, a guest's
// name), written before she hid. Every query, digest and delivery that reads a call is then run, and none holds it. The
// source guard (callNames.guard.test) lists the reads; this reads what comes out, which also covers a spread or a returned row.
// The HTTP routes of a call (`/cli/calls/*`) run these same queries, so they are read here by the query.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { readSaid } from "./orgSaid";
import { pagesInProcess, readAllPages } from "./orgInputPages";

setDefaultTimeout(60_000);
const NOW = Date.now();
const ALT = "mia.alt@example.dev";
const FEATURES = { calls: true, org: true, transcripts: true, line: true, priorities: true };
const HELD = /mia\.cole|mia\.alt/i;

test("no reader of a call gives her address or the part before it, whatever the call stored before she hid", async () => {
  const w: any = await hideWorld(false);
  await w.t.run(async (c: any) => {
    await c.db.patch(w.mia, { name: "Mia Cole", alternate_emails: [ALT] });
    await c.db.patch(w.team, { features: FEATURES });
    await c.db.patch(w.max, { experiments: ["priority_sessions"] });
  });
  const token = "tok-readers";
  await w.t.run(async (c: any) => c.db.insert("api_tokens", { user_id: w.max, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 } as any));

  const seeded = await w.t.run(async (c: any) => {
    const held = [{ id: String(w.mia), name: "mia.cole" }, { id: "dev-1", name: `Mia <${MIA}>` }, { id: String(w.max), name: "Max" }];
    const voices = [{ key: "spk:0", user_id: w.mia, name: ALT, source: "person" }];
    const lines = (transcript_id: any) => [
      { speaker_id: String(w.mia), speaker_name: "mia.cole" },
      { speaker_id: "spk:0", speaker_name: "Speaker 1" },
      { speaker_id: "mic", speaker_name: `Mia (${ALT})` },
      { speaker_id: String(w.mia), speaker_name: MIA },
    ].map((s, i) => ({ transcript_id, seq: i + 1, ...s, text: `needle ${i}`, t0: i, t1: i + 1 }));
    const done = await c.db.insert("transcripts", {
      room_key: "rec:abcdefgh-7201", team_id: w.team, started_by: w.max, status: "ended", started_at: NOW, ended_at: NOW + 9_000, routes: [], last_seq: 4, rec_shared: true,
      short_id: "cl-95", share_token: "share-readers", summary_status: "done", summary: "done", participants: held, speakers: voices,
    } as any);
    for (const s of lines(done)) await c.db.insert("transcript_segments", s as any);
    // The call's chat, a guest who came in under her address, and who pressed Stop.
    await c.db.insert("call_chat_messages", { room_key: "rec:abcdefgh-7201", team_id: w.team, user_id: w.max, text: "hi", transcript_id: done, author_name: MIA, event_guest_name: MIA } as any);
    await c.db.insert("call_chat_messages", { room_key: "rec:abcdefgh-7201", team_id: w.team, user_id: w.max, text: "bye", transcript_id: done, event: "record_off", event_guest_name: `Mia ${MIA}` } as any);
    const link = await c.db.insert("call_guest_links", { room_key: "rec:abcdefgh-7201", team_id: w.team, token: "gl-1", created_by: w.max, created_at: 1, expires_at: NOW + 1e9 } as any);
    const guest = await c.db.insert("call_guests", { link_id: link, room_key: "rec:abcdefgh-7201", team_id: w.team, name: MIA, secret_hash: "x", status: "admitted", created_at: 1, knocked_at: 1, last_seen: 1 } as any);
    await c.db.insert("call_guest_attendance", { transcript_id: done, guest_id: guest, name: MIA, joined_at: 5 } as any);

    // A call still going, read by the dock, and one that waits for its words to be sent to a fed session.
    const live = await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7202", team_id: w.team, started_by: w.max, status: "live", started_at: NOW, routes: [], last_seq: 4, participants: held, speakers: voices } as any);
    for (const s of lines(live)) await c.db.insert("transcript_segments", s as any);
    // A huddle in a channel, which leaves a digest of its words in the chat when its summary is skipped.
    const huddle = await c.db.insert("transcripts", { room_key: "channel:general", team_id: w.team, started_by: w.max, status: "ended", started_at: NOW, ended_at: NOW + 9_000, routes: [], last_seq: 4, summary_status: "pending", participants: held, speakers: voices } as any);
    for (const s of lines(huddle)) await c.db.insert("transcript_segments", s as any);
    return { done, live, huddle };
  });

  // Her address was stored while she showed it, and she hides it now.
  await w.t.run((c: any) => c.db.patch(w.mia, { hide_email: true }));

  const viewer = w.as(w.max);
  const reads: Record<string, unknown> = {};
  reads.webGetCall = await viewer.query(api.transcripts.webGetCall, { transcript_id: seeded.done });
  reads.webGetCallRef = await viewer.query(api.transcripts.webGetCallRef, { ref: "cl-95", from_seq: 1, to_seq: 4 });
  reads.webListCalls = await viewer.query(api.transcripts.webListCalls, { limit: 50 });
  reads.webSearchCalls = await viewer.query(api.transcripts.webSearchCalls, { q: "needle" });
  reads.cliGetCall = await w.t.query(api.transcripts.cliGetCall, { api_token: token, transcript_id: "cl-95" });
  reads.cliListCalls = await w.t.query(api.transcripts.cliListCalls, { api_token: token });
  reads.getSharedCall = await w.t.query(api.publicShare.getSharedCall, { share_token: "share-readers" });
  reads.getForSummary = await w.t.query(internal.transcripts.getForSummary, { transcript_id: seeded.done });
  reads.getLive = await viewer.query(api.transcripts.getLive, { room_key: "rec:abcdefgh-7202" });
  reads.readUnsent = await w.t.query(internal.transcripts.readUnsent, { transcript_id: seeded.live });
  reads.chatList = await viewer.query(api.callChat.list, { room_key: "rec:abcdefgh-7201", transcript_id: seeded.done });
  reads.readSaid = await w.t.run(async (c: any) => {
    const { rows } = await readAllPages(pagesInProcess(c, { userId: w.max, teamId: w.team }), { table: "said_calls", since: 0 }, 40);
    return readSaid(c, w.max, w.team, rows.map((r) => r._id), [], []);
  });
  reads.callLine = await viewer.query(api.priorities.callLine, {});
  reads.listenInputs = await w.t.query(internal.priorityListener.listenInputs, { user_id: w.max, transcript_id: seeded.done });

  // The digest a finished huddle leaves in its room, read from the job that carries it.
  await w.t.mutation(internal.transcripts.setSummary, { transcript_id: seeded.huddle, summary_status: "skipped" });
  const jobs = await w.t.run(async (c: any) => (await c.db.system.query("_scheduled_functions").collect()).map((j: any) => j.args));
  reads.digestJobs = jobs;

  const held = Object.entries(reads).flatMap(([k, v]) => {
    const text = JSON.stringify(v ?? null);
    const at = text.search(HELD);
    return at < 0 ? [] : [`${k}: ...${text.slice(Math.max(0, at - 60), at + 50)}...`];
  });
  expect(held).toEqual([]);
  // The reads are not empty: each answered with the call it was asked about (a read that found nothing proves nothing).
  for (const k of ["webGetCall", "webGetCallRef", "cliGetCall", "getSharedCall", "getForSummary", "getLive", "readUnsent", "chatList"]) expect(reads[k], k).toBeTruthy();
  expect(JSON.stringify(reads.digestJobs)).toContain("needle");
  expect(JSON.stringify(reads.chatList)).toContain("Teammate");
  expect(JSON.stringify(reads.getSharedCall)).toContain("Mia Cole");
});
