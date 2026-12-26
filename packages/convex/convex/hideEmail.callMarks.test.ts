// #602 round 9. What a call's name is read for: the marks around an address, an address that is another one (`kelli@` for
// `li@`), the part before the @ of a person the call knows by id, and what a write reads to decide it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { insertRoomRow } from "./callChat";
import { namesToStore } from "./lib/callSpeakers";
import { loginFor } from "./lib/personNaming";

setDefaultTimeout(60_000);
const NOW = Date.now();
const FEATURES = { calls: true, org: true, transcripts: true, line: true };

/** A call of the other team, which she is not on and which names nobody by id: its names are read by the address they hold. */
async function otherTeamCall(hide: boolean, names: string[], over: { email?: string } = {}) {
  const w: any = await hideWorld(hide);
  if (over.email) await w.t.run((c: any) => c.db.patch(w.mia, { email: over.email }));
  await w.t.run((c: any) => c.db.patch(w.other, { features: FEATURES }));
  const id = await w.t.run(async (c: any) => {
    const t = await c.db.insert("transcripts", {
      room_key: "rec:abcdefgh-7101", team_id: w.other, started_by: w.out, status: "ended", started_at: NOW, routes: [], last_seq: names.length, rec_shared: true,
      participants: names.map((name, i) => ({ id: `guest-${i}`, name })),
    } as any);
    for (const [i, name] of names.entries()) await c.db.insert("transcript_segments", { transcript_id: t, seq: i + 1, speaker_id: `guest-${i}`, speaker_name: name, text: "hello", t0: i, t1: i + 1 });
    return t;
  });
  const web: any = await w.as(w.out).query(api.transcripts.webGetCall, { transcript_id: id });
  return { lines: web.segments.map((s: any) => s.speaker_name) as string[], roster: web.participants.map((p: any) => p.name) as string[] };
}

describe("an address of a person outside the call's team, named by no id, is found through the marks around it", () => {
  const MARKED: Array<[string, string]> = [
    ["an exclamation mark", `${MIA}!`],
    ["a question mark", `${MIA}?`],
    ["emphasis", `**${MIA}**`],
    ["underscores", `_${MIA}_`],
    ["an equals sign", `=${MIA}`],
    ["a full stop", `Write to ${MIA}.`],
    ["a comma", `${MIA}, thanks`],
    ["capitals", MIA.toUpperCase()],
  ];
  for (const [mark, name] of MARKED) {
    test(`${mark} around it changes nothing`, async () => {
      expect((await otherTeamCall(true, [name])).lines).toEqual(["Teammate"]);
      expect((await otherTeamCall(false, [name])).lines).toEqual([name]);
    });
  }

  test("an apostrophe in the part before the @ is part of the address", async () => {
    const email = "o'brien@example.dev";
    for (const name of [email, `<${email}>`, `Mr ${email}!`, email.toUpperCase()]) {
      expect((await otherTeamCall(true, [name], { email })).lines).toEqual(["Teammate"]);
      expect((await otherTeamCall(false, [name], { email })).lines).toEqual([name]);
    }
  });

  test("an alternate address of such a person, which no index holds, is read as written", async () => {
    // The one miss that is stated in the PR text: an account outside the call's team that is named by an alternate address
    // or a mixed-case primary, and by no id, has no index to be found by, and a scan of every account is not made.
    const w: any = await hideWorld(true);
    await w.t.run((c: any) => c.db.patch(w.mia, { alternate_emails: ["mia.alt@example.dev"] }));
    await w.t.run((c: any) => c.db.patch(w.other, { features: FEATURES }));
    const id = await w.t.run(async (c: any) => {
      const t = await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7102", team_id: w.other, started_by: w.out, status: "ended", started_at: NOW, routes: [], last_seq: 1, rec_shared: true, participants: [{ id: "guest-0", name: "mia.alt@example.dev" }] } as any);
      return t;
    });
    const web: any = await w.as(w.out).query(api.transcripts.webGetCall, { transcript_id: id });
    expect(web.participants.map((p: any) => p.name)).toEqual(["mia.alt@example.dev"]);
  });
});

describe("another address that holds hers is not hers", () => {
  const LI = "li@example.dev";
  const read = async (names: string[]) => {
    const w: any = await hideWorld(false);
    await w.t.run((c: any) => c.db.insert("users", { email: LI, hide_email: true } as any));
    await w.t.run((c: any) => c.db.patch(w.other, { features: FEATURES }));
    const id = await w.t.run(async (c: any) => {
      const t = await c.db.insert("transcripts", { room_key: "rec:abcdefgh-7103", team_id: w.other, started_by: w.out, status: "ended", started_at: NOW, routes: [], last_seq: 1, rec_shared: true, participants: names.map((name, i) => ({ id: `guest-${i}`, name })) } as any);
      return t;
    });
    return ((await w.as(w.out).query(api.transcripts.webGetCall, { transcript_id: id })) as any).participants.map((p: any) => p.name) as string[];
  };

  test("a letter, a digit or a dotted word in front of it, or a longer domain after it, is another address", async () => {
    const others = ["kelli@example.dev", "x.li@example.dev", "2li@example.dev", "a_li@example.dev", "a+li@example.dev", "li@example.dev.au", "li@example.devx", "li@example.dev-x", "li@example.dev.x.y"];
    expect(await read([LI, ...others])).toEqual(["Teammate", ...others]);
  });

  test("a mark, a space or a punctuation sign in front of it or after it is not part of the address", async () => {
    const marked = [`(${LI})`, `${LI}.`, `${LI},`, `see ${LI}`, `_${LI}_`, `**${LI}**`, `-${LI}`, `'${LI}'`, `${LI}:`, `"${LI}"`];
    expect(await read(marked)).toEqual(marked.map(() => "Teammate"));
  });
});

describe("the part before the @ of a person the call knows by id", () => {
  const run = async (hide: boolean) => {
    const w: any = await hideWorld(hide);
    await w.t.run((c: any) => c.db.patch(w.mia, { name: "Mia Cole" }));
    await w.t.run((c: any) => c.db.patch(w.team, { features: FEATURES }));
    const share = "share-marks";
    const id = await w.t.run(async (c: any) => {
      const t = await c.db.insert("transcripts", {
        room_key: "rec:abcdefgh-7104", team_id: w.team, started_by: w.mia, status: "ended", started_at: NOW, routes: [], last_seq: 3, rec_shared: true, short_id: "cl-91", share_token: share,
        participants: [{ id: String(w.mia), name: "mia.cole" }, { id: "dev-1", name: "mia.cole" }],
        speakers: [{ key: "spk:0", user_id: w.mia, name: "mia.cole", source: "person" }],
      } as any);
      await c.db.insert("transcript_segments", { transcript_id: t, seq: 1, speaker_id: String(w.mia), speaker_name: "mia.cole", text: "one", t0: 0, t1: 1 });
      await c.db.insert("transcript_segments", { transcript_id: t, seq: 2, speaker_id: "spk:0", speaker_name: "Speaker 1", text: "two", t0: 1, t1: 2 });
      await c.db.insert("transcript_segments", { transcript_id: t, seq: 3, speaker_id: "dev-1", speaker_name: "mia.cole", text: "three", t0: 2, t1: 3 });
      return t;
    });
    const web: any = await w.as(w.max).query(api.transcripts.webGetCall, { transcript_id: id });
    const shared: any = await w.t.query(api.publicShare.getSharedCall, { share_token: share });
    const summary: any = await w.t.query(internal.transcripts.getForSummary, { transcript_id: id });
    return {
      web: { lines: web.segments.map((s: any) => s.speaker_name), roster: web.participants.map((p: any) => p.name), voices: web.speakers.map((x: any) => x.name) },
      shared: { lines: shared.segments.map((s: any) => s.speaker_name), roster: shared.participants.map((p: any) => p.name) },
      summary: summary.lines.map((l: any) => l.speaker),
    };
  };

  test("her own line, roster entry and voice read as her name once she hides, and a device that is no one's reads as it did", async () => {
    const shown = await run(false);
    expect(shown.web).toEqual({ lines: ["mia.cole", "Speaker 1", "mia.cole"], roster: ["mia.cole", "mia.cole"], voices: ["mia.cole"] });
    const hidden = await run(true);
    // The line by the device key `dev-1` names no one: it holds only the part before the @, which is no address.
    expect(hidden.web).toEqual({ lines: ["Mia Cole", "Speaker 1", "mia.cole"], roster: ["Mia Cole", "mia.cole"], voices: ["Mia Cole"] });
    // A public link resolves a voice to its person, as the summary does.
    expect(hidden.shared).toEqual({ lines: ["Mia Cole", "Mia Cole", "mia.cole"], roster: ["Mia Cole", "mia.cole"] });
    expect(hidden.summary).toEqual(["Mia Cole", "Mia Cole", "mia.cole"]);
  });
});

describe("what a write reads", () => {
  const reads = async (names: Array<{ id: string; name: string }>, line: { id: string; name: string }) => {
    const w: any = await hideWorld(true);
    const people: string[] = [];
    for (let i = 0; i < 20; i++) people.push(String(await w.t.run((c: any) => c.db.insert("users", { name: `P${i}`, email: `p${i}@example.dev` } as any))));
    const got: string[] = [];
    await w.t.run(async (c: any) => {
      const ctx = { db: { get: (id: any) => { got.push(String(id)); return c.db.get(id); }, normalizeId: (t: string, id: string) => c.db.normalizeId(t, id), query: (t: string) => c.db.query(t) } };
      const t = { team_id: w.team, participants: [...people.map((id, i) => ({ id, name: `P${i}` })), ...names], speakers: [] };
      await namesToStore(ctx, t as any, [{ speaker_id: line.id === "mia" ? String(w.mia) : line.id, speaker_name: line.name }]);
    });
    return got.length;
  };

  test("a line by one person, with no @ in its name, reads that person alone", async () => {
    expect(await reads([], { id: "mia", name: "Mia" })).toBe(1);
    expect(await reads([], { id: "mic", name: "Pat" })).toBe(0);
  });

  test("a name that holds an @ reads the people the call names, its team and the account of that address", async () => {
    expect(await reads([], { id: "mic", name: "bob@example.dev" })).toBeGreaterThan(20);
  });
});

describe("a login that is a capital word", () => {
  test("a machine's profile name is the person's own even when it is one capitalised word, a name elsewhere", async () => {
    const namer: any = { address: async () => null, name: async () => "Pat" };
    expect(await loginFor(namer, "Mia", { email: "mia@example.dev" })).toBe("Pat");
    expect(await loginFor(namer, "Zed", { email: "mia@example.dev" })).toBe("Zed");
  });
});

describe("a chat line written while no call is live", () => {
  test("its sender's name is read for an address through the team of the row, an alternate address of a teammate included", async () => {
    for (const hide of [false, true]) {
      const w: any = await hideWorld(hide);
      await w.t.run((c: any) => c.db.patch(w.mia, { alternate_emails: ["mia.alt@example.dev"] }));
      const stored = await w.t.run(async (c: any) => {
        const out: string[] = [];
        for (const name of [MIA, "mia.alt@example.dev"]) {
          const id = await insertRoomRow(c, { room_key: "rec:abcdefgh-7105", team_id: w.team, user_id: w.max, text: "hi", author_name: name } as any);
          out.push((await c.db.get(id)).author_name);
        }
        return out;
      });
      expect(stored).toEqual(hide ? ["Teammate", "Teammate"] : [MIA, "mia.alt@example.dev"]);
    }
  });
});
