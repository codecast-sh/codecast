// The VoIP ring names the server that rang, by the stamp every Expo push from
// that server carries, so a phone signed in to several servers never answers
// one server's call against another.
import { describe, expect, test } from "bun:test";
import { buildVoipRingPayload } from "./apnsVoip";
import { buildExpoPushMessage } from "./lib/expoPushMessage";

const args = { invite_id: "inv1", room_key: "room1", caller_id: "u1", caller_name: "Ada" };
const OWN = { CONVEX_CLOUD_ORIGIN: "https://internal.example.net:3210" };

const meta = (payload: Record<string, unknown>) => (payload.incomingCall as { metadata: Record<string, unknown> }).metadata;

describe("buildVoipRingPayload", () => {
  test("stamps the ring with this server, the same identity its pushes carry", () => {
    const payload = buildVoipRingPayload(args, undefined, OWN, 1_000);
    expect(meta(payload).server).toBe("internal.example.net:3210");
    const push = buildExpoPushMessage({ push_token: "t", title: "x", body: "y", data: { type: "huddle_ring" } }, undefined, OWN);
    expect(meta(payload).server).toBe(push.data.server);
  });

  test("keeps what the app joins with, and leaves the stamp out when the server does not know its address", () => {
    const payload = buildVoipRingPayload(args, "Fix the build", {}, 1_000);
    expect(meta(payload)).toEqual({ type: "huddle_ring", invite_id: "inv1", room_key: "room1", anchor_title: "Fix the build" });
    expect((payload.incomingCall as { serverCallId: string }).serverCallId).toBe("inv1");
  });
});
