import { AudioStream, Room, RoomEvent, TrackSource } from "@livekit/rtc-node";
import { scribe } from "./scribe.mjs";

const endpoint = new URL("/calls/scribe", process.env.CONVEX_SITE_URL);
const secret = process.env.CALL_SCRIBE_SECRET;
if (!secret || endpoint.protocol !== "https:") throw Error("Set CALL_SCRIBE_SECRET and an HTTPS CONVEX_SITE_URL");
const worker = crypto.randomUUID();

async function post(body, turn) {
  const headers = { authorization: "Bearer " + secret, "x-worker": worker };
  if (turn) headers["x-turn"] = JSON.stringify(turn);
  headers["content-type"] = turn ? "audio/wav" : "application/json";
  const res = await fetch(endpoint, { method: "POST", headers, body, redirect: "error",
    signal: AbortSignal.timeout(turn ? 18000 : 3500) });
  if (!res.ok) throw Error("Scribe HTTP " + res.status);
  return res.json();
}

const { run, shutdown } = scribe({ AudioStream, Room, RoomEvent, TrackSource }, post);
// A deploy stops this process while calls are running.
process.on("SIGTERM", shutdown);
await run();
process.exit(0);
