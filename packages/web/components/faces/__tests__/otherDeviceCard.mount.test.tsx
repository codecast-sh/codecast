import { describe, expect, test } from "bun:test";
import { CALL_OVER } from "../../../lib/calls/joinRetry";
import type { FaceCard } from "../../../lib/faces/faceRow";
import { EngagementCard, mount } from "./faceRowHarness";

type Pressed = { action: string; card: FaceCard };
const pressInto = (log: Pressed[]) => {
  const on = (action: string) => (card: FaceCard) => log.push({ action, card });
  return {
    join: on("join"), snooze: on("snooze"), end: on("end"), mute: on("mute"), camera: on("camera"),
    call: on("call"), answer: on("answer"), decline: on("decline"), cancel: on("cancel"), moveHere: on("moveHere"), retry: on("retry"),
  };
};

describe("the card for a call on another device", () => {
  // ct-108512: in a huddle on another device, this one offers to move the
  // call here and nothing that would act on a call it does not hold.
  test("on another device: the room's name and Move here, no mute, camera or Leave", async () => {
    const log: Pressed[] = [];
    const card: FaceCard = { kind: "other-device", roomKey: "channel:c1", title: "team", moveHere: true };
    const h = await mount(<EngagementCard card={card} density="bar" actions={pressInto(log)} />);
    expect(h.q(".walkie-stage")!.textContent).toBe("team on your other device");
    expect(h.all(".walkie-strip-actions [data-card-action]").map((el) => el.getAttribute("data-card-action"))).toEqual(["move-here"]);
    await h.click(h.q('[data-card-action="move-here"]')!);
    expect(log).toEqual([{ action: "moveHere", card }]);
  });
});

describe("the card for a join the connection is holding up", () => {
  const live: Extract<FaceCard, { kind: "live" }> = {
    kind: "live", roomKey: "channel:c1", title: "team", end: true, mute: true, muted: true,
    camera: true, cameraOn: false, words: null, hearing: null, private: false,
  };

  test("a slow join says it is still trying, and keeps Leave", async () => {
    const h = await mount(<EngagementCard card={{ ...live, joining: true, stalled: true }} density="bar" actions={pressInto([])} />);
    expect(h.q(".walkie-stage")!.textContent).toBe("Slow connection, still trying");
    expect(h.q('[data-card-action="end"]')).not.toBeNull();
  });

  // ct-116786: a failed join drew the room's name with Mute and Leave, which
  // is the card of a call you are in.
  test("a failed join says so and offers it again, with no controls of a call", async () => {
    const log: Pressed[] = [];
    const card: FaceCard = { ...live, failed: "Could not reach the huddle" };
    const h = await mount(<EngagementCard card={card} density="bar" actions={pressInto(log)} />);
    expect(h.q(".walkie-stage")!.textContent).toBe("Could not reach the huddle");
    expect(h.all("[data-card-action]").map((el) => el.getAttribute("data-card-action"))).toEqual(["retry", "dismiss"]);
    await h.click(h.q('[data-card-action="retry"]')!);
    expect(log).toEqual([{ action: "retry", card }]);
  });

  test("a ring answered after the call ended has nothing to try again", async () => {
    const h = await mount(<EngagementCard card={{ ...live, failed: CALL_OVER }} density="bar" actions={pressInto([])} />);
    expect(h.all("[data-card-action]").map((el) => el.getAttribute("data-card-action"))).toEqual(["dismiss"]);
  });

  test("a ring that has not gone out yet does not claim to be ringing", async () => {
    const card: FaceCard = { kind: "ring-out", roomKey: "dm:a:b", to: "b", name: "Bo", cancel: true, status: "ringing", hangUp: true, stalled: true };
    const h = await mount(<EngagementCard card={card} density="bar" actions={pressInto([])} />);
    expect(h.q(".ring-card-line")!.textContent).toBe("Slow connection, still trying");
  });
});
