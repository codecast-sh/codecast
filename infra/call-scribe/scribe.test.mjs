import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { scribe } from "./scribe.mjs";

const TrackSource = { SOURCE_MICROPHONE: 2 };
const RoomEvent = { TrackPublished: "published", TrackSubscribed: "subscribed", TrackUnsubscribed: "unsubscribed", Disconnected: "disconnected" };

async function until(ok, what) {
  for (let i = 0; i < 400; i++) { if (ok()) return; await delay(10); }
  assert.fail("never happened: " + what);
}

// One call with synthetic microphones. `poll` answers a sync, `send` a turn.
function call({ poll, send = async () => true, speakers = ["ana"] }) {
  const rooms = [], polls = [], sent = [], gone = new Set();
  class Room {
    remoteParticipants = new Map();
    handlers = {};
    constructor() { rooms.push(this); }
    on(event, fn) { this.handlers[event] = fn; }
    async connect() {}
    async disconnect() { this.left = true; }
  }
  class AudioStream {
    constructor(track) { this.track = track; }
    getReader() { return this.track; }
  }
  function mic(speaker) {
    // Quiet first, so the detector learns the room before anyone speaks.
    const queue = Array.from({ length: 100 }, () => new Int16Array(240));
    let waiting, over = false;
    const next = () => queue.length ? { value: { data: queue.shift() } } : over ? { done: true } : null;
    const settle = () => { const item = waiting && next(); if (item) { waiting(item); waiting = undefined; } };
    const track = {
      read: () => new Promise(resolve => { waiting = resolve; settle(); }),
      async cancel() { over = true; queue.length = 0; settle(); },
    };
    rooms[0].handlers.subscribed(track, { sid: speaker, source: TrackSource.SOURCE_MICROPHONE }, { identity: speaker });
    return async (ms, level) => {
      for (let at = 0; at < ms; at += 10) queue.push(new Int16Array(240).fill(level));
      settle();
      await until(() => !queue.length, "audio read");
    };
  }
  const job = { job: "job", url: "", token: "t", elapsed: 0, members: speakers, remaining: 12_000 };
  const it = scribe({ AudioStream, Room, RoomEvent, TrackSource }, async (body, turn) => {
    if (turn) { sent.push(turn); return send(turn, sent.length); }
    polls.push(JSON.parse(body));
    for (const id of polls.at(-1).failed) gone.add(id);
    return (await poll(job, polls.length)).filter(j => !gone.has(j.job));
  });
  const running = it.run();
  return { it, running, rooms, polls, sent, mic, joined: () => until(() => rooms.length, "join") };
}
const says = async (mic, ms = 600) => { await mic(ms, 8000); await mic(1400, 0); };
const starts = sent => sent.map(t => [t.speaker, t.seq]);

test("one speaker's slow turn holds up no other speaker, and each speaker's turns stay in order", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const c = call({ speakers: ["ana", "ben", "cat"], poll: job => [job], send: turn => turn.speaker === "ana" ? held : true });
  await c.joined();
  const ana = c.mic("ana"), ben = c.mic("ben"), cat = c.mic("cat");
  await says(ana);
  await says(ana);
  await says(ben);
  await says(cat);
  await until(() => c.sent.length >= 3, "the other speakers' turns");
  assert.deepEqual(starts(c.sent), [["ana", 1], ["ben", 3], ["cat", 4]]);
  release(true);
  await until(() => c.sent.length === 4, "the second turn");
  assert.deepEqual(starts(c.sent).at(-1), ["ana", 2]);
  c.it.shutdown();
  await c.running;
});

test("a call given up still delivers its waiting turns and the sentence being spoken, and says so at once", async () => {
  let down = true;
  const c = call({
    poll: (job, n) => n === 1 ? [{ ...job, remaining: 700 }] : [],
    send: async () => { if (down) throw Error("503"); return true; },
  });
  await c.joined();
  const ana = c.mic("ana");
  await says(ana);
  await says(ana);
  await ana(900, 8000);
  await until(() => c.polls.length === 2, "the release");
  assert.deepEqual(c.polls[1].failed, ["job"]);
  assert.equal(c.rooms[0].left, true);
  down = false;
  await until(() => new Set(c.sent.map(t => t.seq)).size === 3, "every captured turn");
  c.it.shutdown();
  await c.running;
});

test("a call the backend took back sends nothing more, neither waiting turns nor the open sentence", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const c = call({ poll: (job, n) => n === 1 ? [job] : [], send: () => held });
  await c.joined();
  const ana = c.mic("ana");
  await says(ana);
  await says(ana);
  await ana(900, 8000);
  await until(() => c.rooms[0].left, "the stop");
  release(true);
  await delay(50);
  assert.deepEqual(starts(c.sent), [["ana", 1]]);
  c.it.shutdown();
  await c.running;
});

test("a stopping worker hands its calls over, takes no new one, and exits once its words are saved", async () => {
  let saved = 0;
  const c = call({
    poll: (job, n) => n === 1 ? [job] : n === 2 ? [{ ...job, job: "new" }] : [],
    send: async () => { await delay(100); saved++; return true; },
  });
  await c.joined();
  const ana = c.mic("ana");
  await ana(900, 8000);
  c.it.shutdown();
  await c.running;
  assert.equal(saved, 1);
  assert.deepEqual(c.polls.slice(1).map(p => p.failed), [["job"], ["new"]]);
  assert.equal(c.rooms.length, 1);
});
