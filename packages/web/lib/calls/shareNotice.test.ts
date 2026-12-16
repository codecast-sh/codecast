import { describe, expect, test } from "bun:test";
import type { ParticipantTile } from "./callMedia";
import { shareToJoin } from "./shareNotice";

const tile = (identity: string, kind: "camera" | "screen", isLocal: boolean, sid = "1") =>
  ({ key: `${identity}:${kind}:${sid}`, identity, name: identity, isLocal, kind, track: {} as any }) as ParticipantTile;

describe("shareToJoin", () => {
  test("someone else's share is the one to join", () => {
    expect(shareToJoin([tile("cam", "camera", false), tile("cam", "screen", false)], new Set())?.key).toBe("cam:screen:1");
  });

  test("your own share and cameras are never news", () => {
    expect(shareToJoin([tile("me", "screen", true), tile("cam", "camera", false)], new Set())).toBeNull();
  });

  test("a dismissed share stays dismissed, a new share after it shows again", () => {
    const dismissed = new Set(["cam:screen:1"]);
    expect(shareToJoin([tile("cam", "screen", false, "1")], dismissed)).toBeNull();
    expect(shareToJoin([tile("cam", "screen", false, "2")], dismissed)?.key).toBe("cam:screen:2");
  });
});
