import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// A call's names leave the server by one door, lib/callSpeakers (`callNames`, and `namesToStore` on the way in). A stored
// `participants`, `speakers` or `speaker_name` is the name of a person, and one that holds an address of someone who hides
// theirs must never be sent, printed or put into other text. This lists every read of those three fields in a convex
// module outside the door, and why each returns no name: an id, a key, a count, a membership check, a write that goes
// back to the same row, or a field of something that is no call. A new read fails here until it is listed, or goes
// through the door. It sees `x.participants`, `x["participants"]`, and the field in an object pattern or shorthand with or without a default
// (`({ speaker_name })`, `{ participants = [] } = t`); a spread or a returned row is read by hideEmail.callReaders.test.

const FIELD = /\.(?:participants|speakers|speaker_name)\b|\{(?:[^{}]*,)?\s*(?:participants|speakers|speaker_name)\b(?!\s*:)[^{}]*\}|\[\s*["'](?:participants|speakers|speaker_name)["']\s*\]/g;

const READS: Record<string, { count: number; why: string }> = {
  "callRecordings.ts": { count: 1, why: "LiveKit's own participant list, handed on as a shorthand, not a call's stored roster" },
  "callRooms.ts": { count: 1, why: "membership: is this person on the roster (ids only)" },
  "chat.ts": { count: 1, why: "the roster's user ids decide who a huddle digest's room holds" },
  "expectations.ts": { count: 1, why: "voice key to user id, for who a priority's line was said by" },
  "huddleBackfill.ts": { count: 3, why: "merges stored rosters into one stored roster by id, and sends nothing out" },
  "lib/callGuestAdmission.ts": { count: 1, why: "the roster's ids, to tell a guest who spoke" },
  "lib/callReadAccess.ts": { count: 1, why: "membership: is this person on the roster (ids only)" },
  "lib/callRecordingRuns.ts": { count: 1, why: "membership: is this person on the roster (ids only)" },
  "lib/livekitServer.ts": { count: 2, why: "LiveKit's own participant list, not a call's stored roster" },
  "lib/priorityAfterCall.ts": { count: 1, why: "the roster's ids, for whose priorities a call reaches" },
  "lib/slackHuddles.ts": { count: 4, why: "a Slack huddle's member ids, not a call's stored roster" },
  "lib/speechPassSpeakers.ts": { count: 2, why: "the user ids of the voices already named, to look the others up" },
  "lib/speechPipeline.ts": { count: 3, why: "`deps.speakers`, the speaker recognizer, no call field" },
  "meetingBots.ts": { count: 2, why: "a meeting participant's own display name for the bot's chat line, which insertRoomRow and relayLineToFeeds take through the door" },
  "orgInputPages.ts": { count: 1, why: "whether the call has a roster at all (a length)" },
  "priorities.ts": { count: 1, why: "the roster's ids, for whose priorities a call waits on" },
  "priorityCallReads.ts": { count: 2, why: "voice key to user id, and membership by id" },
  "slackHuddles.ts": { count: 2, why: "a Slack huddle's member ids, not a call's stored roster" },
  "threadReads.ts": { count: 4, why: "a task thread's participants (user ids), no call" },
  "threads.ts": { count: 1, why: "a task thread's participants (user ids), no call" },
  "transcripts.ts": {
    count: 16,
    why: "writeSegments (the sent name goes through namesToStore, the roster gains ids), the voices' presence and kind (no names), the speaker writers' key and entry checks, and writes back to the same row",
  },
  "voiceprints.ts": { count: 2, why: "a voice entry's user id, to clear a revoked voiceprint" },
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "_generated" || name === "node_modules") continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) sources(abs, out);
    else if (/\.ts$/.test(name) && !/\.(test|testing|testkit)\./.test(name)) out.push(abs);
  }
  return out;
}

const code = (src: string): string =>
  src
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .map((line) => line.replace(/\s\/\/.*$/, ""))
    .join("\n");

const root = __dirname;
const found = new Map<string, number>();
for (const file of sources(root)) {
  const rel = relative(root, file);
  if (rel === "lib/callSpeakers.ts") continue;
  const n = (code(readFileSync(file, "utf8")).match(FIELD) ?? []).length;
  if (n) found.set(rel, n);
}

describe("a call's names leave the server through lib/callSpeakers", () => {
  test("every read of participants, speakers or speaker_name outside it is listed with why it returns no name", () => {
    const seen = Object.fromEntries([...found].sort());
    const listed = Object.fromEntries(Object.entries(READS).map(([file, r]) => [file, r.count]));
    expect(seen).toEqual(listed);
  });

  test("the names a call's chat rows carry are read in callChat.ts alone, and only to be set through the door or tested for being there", () => {
    // `author_name` (a meeting's participant) and `event_guest_name` (a guest who pressed Stop) are typed by someone outside. The
    // reads: `shown(r, ...)` of the list (callNames on the call that holds the row, or on its team), the truthiness of one for the
    // avatar and for "mine", the loop that builds the list's names, and insertRoomRow's pass of the sent name through the door.
    const chat = /\.(?:author_name|event_guest_name)\b/g;
    const files = new Map<string, number>();
    for (const file of sources(root)) {
      const text = code(readFileSync(file, "utf8"));
      if (!text.includes("call_chat_messages") || file.endsWith("schema.ts") || file.endsWith("Schema.ts")) continue;
      const n = (text.match(chat) ?? []).length;
      if (n) files.set(relative(root, file), n);
    }
    expect(Object.fromEntries([...files].sort())).toEqual({ "callChat.ts": 11 });
  });

  test("the door is the only module that turns them into names", () => {
    const door = readFileSync(join(root, "lib/callSpeakers.ts"), "utf8");
    expect(door).toContain("export async function callNames(");
    expect(door).toContain("export async function namesToStore(");
    // Both ask for the call and the segments: a caller cannot name a line without saying which.
    expect(door).toMatch(/callNames\(ctx: any, t: CallRow, segments: ReadonlyArray<Named>\)/);
    expect(door).toMatch(/namesToStore\(ctx: any, t: CallRow, segments: ReadonlyArray<Named>\)/);
  });

  test("every listed module exists and every reason says something", () => {
    for (const [file, r] of Object.entries(READS)) {
      expect(statSync(join(root, file)).isFile()).toBe(true);
      expect(r.why.length).toBeGreaterThan(10);
    }
  });
});
