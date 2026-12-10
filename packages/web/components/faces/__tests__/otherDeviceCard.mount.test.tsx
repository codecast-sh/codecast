import { describe, expect, test } from "bun:test";
import type { FaceCard } from "../../../lib/faces/faceRow";
import { EngagementCard, mount } from "./faceRowHarness";

type Pressed = { action: string; card: FaceCard };
const pressInto = (log: Pressed[]) => {
  const on = (action: string) => (card: FaceCard) => log.push({ action, card });
  return {
    join: on("join"), snooze: on("snooze"), end: on("end"), mute: on("mute"), camera: on("camera"),
    call: on("call"), answer: on("answer"), decline: on("decline"), cancel: on("cancel"), moveHere: on("moveHere"),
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
