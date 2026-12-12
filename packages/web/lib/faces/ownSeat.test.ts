import { describe, expect, test } from "bun:test";
import { deriveFaceRow } from "./faceRow";
import { NOW, ME, ANN, input, seat, call, states } from "./faceRowFixtures";

describe("my seat on another device", () => {
  // ct-108512: Alex in the huddle on two computers. The one not holding the
  // media drew his seat as its own call: a live card whose camera and mute
  // acted on nothing there and whose End took the seat from the other one.
  test("(6b) my seat on another device, no call anywhere on this desktop: no call here, Move here", () => {
    const row = deriveFaceRow(
      input({ seatHeldHere: false, liveRooms: [{ room_key: "channel:c1", seat: "call", members: [seat(ME), seat(ANN)] }] }),
      null,
    );
    expect(row.room).toBeNull();
    expect(row.me).toBeNull();
    expect(states(row)[ANN]).not.toBe("live-with-me");
    expect(row.card).toMatchObject({ kind: "other-device", roomKey: "channel:c1", moveHere: true });
  });

  test("(6c) the room another device took from this client is not drawn as held, even in a browser", () => {
    const row = deriveFaceRow(
      input({
        call: { ...call("channel:c1"), phase: "idle", roomKey: null, onOtherDevice: { roomKey: "channel:c1", at: NOW } },
        liveRooms: [{ room_key: "channel:c1", seat: "call", members: [seat(ME), seat(ANN)] }],
      }),
      null,
    );
    expect(row.room).toBeNull();
    expect(row.card).toMatchObject({ kind: "other-device", roomKey: "channel:c1" });
  });

  test("(6d) moved back here: the call is this machine's again", () => {
    const row = deriveFaceRow(
      input({
        call: call("channel:c1"),
        seatHeldHere: false,
        occupancy: { "channel:c1": [seat(ME), seat(ANN)] },
        liveRooms: [{ room_key: "channel:c1", seat: "call", members: [seat(ME), seat(ANN)] }],
      }),
      null,
    );
    expect(row.room).toBe("channel:c1");
    expect(row.card.kind).toBe("live");
  });
});
