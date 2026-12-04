import { describe, expect, it, mock } from "bun:test";

const banners: Array<{ title: string; body: string; data: any }> = [];
const realDesktop = { ...(await import("../desktop")) };
let panelWindow = false;
mock.module("../desktop", () => ({
  ...realDesktop,
  isCallPanelWindow: () => panelWindow,
  notifyNative: async (title: string, body: string, data: any) => (banners.push({ title, body, data }), true),
}));

const { announceScreenShare } = await import("./shareBanner");
const { openCallStage, closeCallStage } = await import("./callStage");
const { TOASTLESS_WINDOW_CLASS } = await import("./sayRefusal");

function withDocument(focused: boolean, classes: string[] = []) {
  (globalThis as any).document = {
    hasFocus: () => focused,
    documentElement: { classList: { contains: (c: string) => classes.includes(c) } },
  };
}

const share = { roomKey: "room-1", identity: "u-ada", name: "Ada Lovelace", trackSid: "TR_1" };

describe("a teammate's screen share", () => {
  it("goes up as a forced system banner with their first name, keyed by the track", () => {
    banners.length = 0;
    withDocument(false);
    announceScreenShare(share);
    expect(banners).toEqual([
      {
        title: "Ada is sharing their screen",
        body: "Open the call to watch",
        data: { key: "share:room-1:TR_1", kind: "screen_share", force: true },
      },
    ]);
  });

  it("stays quiet for a person already watching the stage", () => {
    banners.length = 0;
    withDocument(true);
    openCallStage();
    announceScreenShare(share);
    closeCallStage();
    panelWindow = true;
    announceScreenShare(share);
    expect(banners).toHaveLength(0);
  });

  it("still speaks over the app when the stage is not what is on screen", () => {
    banners.length = 0;
    // The app focused with the stage closed, and the voice window's float.
    panelWindow = false;
    withDocument(true);
    announceScreenShare(share);
    panelWindow = true;
    withDocument(true, [TOASTLESS_WINDOW_CLASS]);
    announceScreenShare(share);
    expect(banners).toHaveLength(2);
    delete (globalThis as any).document;
  });
});
