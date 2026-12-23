import { lease, sendTurn } from "./recovery.mjs";
import { AudioStream, Room, RoomEvent, TrackSource } from "@livekit/rtc-node";
import { turns } from "./turns.mjs";
import { setTimeout as delay } from "node:timers/promises";

const endpoint = new URL("/calls/scribe", process.env.CONVEX_SITE_URL);
const secret = process.env.CALL_SCRIBE_SECRET;
if (!secret || endpoint.protocol !== "https:") throw Error("Set CALL_SCRIBE_SECRET and an HTTPS CONVEX_SITE_URL");
const worker = crypto.randomUUID();
const active = new Map();
const failed = new Set();

async function post(body, turn) {
  const headers = { authorization: "Bearer " + secret, "x-worker": worker };
  if (turn) headers["x-turn"] = JSON.stringify(turn);
  headers["content-type"] = turn ? "audio/wav" : "application/json";
  const res = await fetch(endpoint, { method: "POST", headers, body, redirect: "error",
    signal: AbortSignal.timeout(turn ? 18000 : 3500) });
  if (!res.ok) throw Error("Scribe HTTP " + res.status);
  return res.json();
}

function start({ job, url, token, elapsed, members }) {
  const room = new Room();
  const readers = new Map();
  const epoch = performance.now() - elapsed;
  const clock = () => performance.now() - epoch;
  let queue = Promise.resolve(), seq = 0, closed = false;
  const state = { connected: false, members, stop, subscribe, lease: lease(fail), lastSpeech: performance.now() };
  active.set(job, state);
  function stop() {
    if (closed) return;
    closed = true;
    state.lease.cancel();
    active.delete(job);
    for (const reader of readers.values()) void reader.cancel();
    void room.disconnect().catch(() => {});
  }
  function fail() {
    if (closed) return;
    console.error("Scribe unavailable, releasing call", job);
    failed.add(job);
    stop();
  }
  function subscribe(pub, p) {
    if (pub.source === TrackSource.SOURCE_MICROPHONE)
      pub.setSubscribed(!closed && state.members.includes(p.identity));
  }
  async function listen(track, pub, p) {
    if (closed || pub.source !== TrackSource.SOURCE_MICROPHONE || readers.has(pub.sid)) return;
    const speaker = p.identity;
    const reader = new AudioStream(track, 24000, 1).getReader();
    readers.set(pub.sid, reader);
    const vad = turns((start, audio) => {
      const turn = { job, speaker, start, seq: ++seq };
      queue = queue.then(async () => {
        await sendTurn(() => post(audio, turn), () => closed);
      }).catch(fail);
    });
    let last = clock();
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        last = clock();
        if (state.members.includes(speaker) && vad.push(value.data, last)) state.lastSpeech = performance.now();
      }
      if (!closed) vad.finish(last);
    } finally {
      readers.delete(pub.sid);
    }
  }
  room.on(RoomEvent.TrackPublished, subscribe);
  room.on(RoomEvent.TrackSubscribed, (...args) => listen(...args).catch(fail));
  room.on(RoomEvent.TrackUnsubscribed, (_, pub) => void readers.get(pub.sid)?.cancel());
  room.on(RoomEvent.Disconnected, fail);
  room.connect(url, token, { autoSubscribe: false, dynacast: false }).then(() => {
    if (closed) return room.disconnect();
    state.connected = true;
    state.room = room;
    for (const p of room.remoteParticipants.values()) for (const pub of p.trackPublications.values()) subscribe(pub, p);
  }).catch(fail);
}

for (;;) {
  try {
    const connected = [...active].filter(([, s]) => s.connected).map(([id]) => id);
    const released = [...failed];
    const sent = performance.now();
    const quiet = connected.map(job => ({ job, ms: sent - active.get(job).lastSpeech }));
    const jobs = await post(JSON.stringify({ connected, failed: released, quiet }));
    for (const id of released) failed.delete(id);
    for (const [id, state] of active) if (!jobs.some(j => j.job === id)) state.stop();
    for (const j of jobs) {
      const state = active.get(j.job);
      if (!state) {
        if (j.token && !failed.has(j.job)) start(j);
      } else if (state.members.join() !== j.members.join()) {
        state.members = j.members;
        if (state.room) for (const p of state.room.remoteParticipants.values())
          for (const pub of p.trackPublications.values()) state.subscribe(pub, p);
      }
      active.get(j.job)?.lease.renew(j.remaining, performance.now() - sent);
    }
  } catch {
    console.error("Scribe sync failed, retaining unexpired calls");
  }
  await delay(1500);
}
