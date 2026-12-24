import { lease, outbox } from "./recovery.mjs";
import { turns } from "./turns.mjs";

// The backend takes a released call's captured words for the same minute
// (DRAIN in convex/callScribe.ts).
const DRAIN = 60_000;

// Every call this worker holds. LiveKit and the backend are passed in.
export function scribe({ AudioStream, Room, RoomEvent, TrackSource }, post) {
  const active = new Map();
  const failed = new Set();
  const draining = new Set();
  let stopping = false, wake = () => {};

  function start({ job, url, token, elapsed, members }) {
    const room = new Room();
    const mics = new Map();
    const epoch = performance.now() - elapsed;
    const clock = () => performance.now() - epoch;
    const turnsOut = outbox(() => fail("a turn kept failing"));
    let seq = 0, closed = false;
    const state = { connected: false, members, stop, fail, subscribe, lease: lease(() => fail("lease ran out")), lastSpeech: performance.now() };
    active.set(job, state);
    function close(drainMs) {
      closed = true;
      state.lease.cancel();
      active.delete(job);
      turnsOut.close(drainMs);
      for (const { reader } of mics.values()) void reader.cancel();
      void room.disconnect().catch(() => {});
    }
    // The backend took the call back: transcription was switched off or the
    // call ended. Nothing captured may be sent.
    function stop() {
      if (!closed) close(0);
    }
    // This worker gives the call up and a client takes over. What was said
    // up to now is ours to deliver, the sentence being spoken included.
    function fail(reason) {
      if (closed) return;
      console.error("Scribe unavailable, releasing call", job, reason);
      for (const mic of mics.values()) mic.finish();
      close(DRAIN);
      failed.add(job);
      const sent = turnsOut.settled().finally(() => draining.delete(sent));
      draining.add(sent);
      wake();
    }
    function subscribe(pub, p) {
      if (pub.source === TrackSource.SOURCE_MICROPHONE)
        pub.setSubscribed(!closed && state.members.includes(p.identity));
    }
    async function listen(track, pub, p) {
      if (closed || pub.source !== TrackSource.SOURCE_MICROPHONE || mics.has(pub.sid)) return;
      const speaker = p.identity;
      const reader = new AudioStream(track, 24000, 1).getReader();
      const vad = turns((start, audio) => {
        const turn = { job, speaker, start, seq: ++seq };
        turnsOut.add(speaker, () => post(audio, turn));
      });
      let last = clock();
      mics.set(pub.sid, { reader, finish: () => vad.finish(last) });
      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (done || closed) break;
          last = clock();
          if (state.members.includes(speaker) && vad.push(value.data, last)) state.lastSpeech = performance.now();
        }
        if (!closed) vad.finish(last);
      } finally {
        mics.delete(pub.sid);
      }
    }
    room.on(RoomEvent.TrackPublished, subscribe);
    room.on(RoomEvent.TrackSubscribed, (...args) => listen(...args).catch(() => fail("a microphone could not be read")));
    room.on(RoomEvent.TrackUnsubscribed, (_, pub) => void mics.get(pub.sid)?.reader.cancel());
    room.on(RoomEvent.Disconnected, () => fail("the room disconnected"));
    room.connect(url, token, { autoSubscribe: false, dynacast: false }).then(() => {
      if (closed) return room.disconnect();
      state.connected = true;
      state.room = room;
      for (const p of room.remoteParticipants.values()) for (const pub of p.trackPublications.values()) subscribe(pub, p);
    }).catch(() => fail("the room could not be joined"));
  }

  async function sync() {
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
        if (stopping) failed.add(j.job);
        else if (j.token && !failed.has(j.job)) start(j);
      } else if (state.members.join() !== j.members.join()) {
        state.members = j.members;
        if (state.room) for (const p of state.room.remoteParticipants.values())
          for (const pub of p.trackPublications.values()) state.subscribe(pub, p);
      }
      active.get(j.job)?.lease.renew(j.remaining, performance.now() - sent);
    }
  }

  return {
    // Polls until shutdown. A call given up is reported at once, since a
    // client can take it over only when the backend knows.
    async run() {
      for (;;) {
        let pause = 1500;
        try {
          await sync();
          if (failed.size) pause = 0;
          else if (stopping) return void await Promise.all(draining);
        } catch {
          console.error("Scribe sync failed, retaining unexpired calls");
        }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, pause);
          wake = () => { clearTimeout(timer); resolve(); };
        });
      }
    },
    shutdown() {
      stopping = true;
      for (const state of active.values()) state.fail("worker stopping");
      wake();
    },
  };
}
