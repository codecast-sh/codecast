// ct-102852: on a teammate's card, the name block (the card's one large
// target) opens the chat with them in one click. It used to open their
// profile at /org/@<handle>, which redirected to /team/<handle>, and only
// there could the reader press "Open in chat": two page loads and a second
// click to message someone.
import { describe, expect, test } from "bun:test";
import { ANN, ME, activeTeamIdOf, bar, dmKeyFor, entry, mount, openedChat, rowOf, useInboxStore } from "./faceRowHarness";

describe("a teammate's name on their card opens the chat with them", () => {
  test("with a DM already open, one click on the name lands in it, not on their profile", async () => {
    const DM = "chatchannels:dm-ann";
    useInboxStore.setState({
      chatChannels: { [DM]: { _id: DM, kind: "dm", dm_key: dmKeyFor(activeTeamIdOf(useInboxStore.getState()) ?? "", [ME, ANN]) } },
      chatMessages: {},
      chatReads: {},
    } as any);
    const profiles: any[] = [];
    const h = await mount(bar(rowOf([entry(ANN, "Ann")]), { onOpenProfile: (m: any) => profiles.push(m) }));
    await h.click(h.circle(ANN));
    openedChat.length = 0;
    await h.click(h.q("[data-member-card] .face-card-name")!);
    expect(profiles.map((m) => String(m._id))).toEqual([]);
    expect(openedChat).toEqual([`/chat/${DM}`]);
  });

  test("with no DM yet, the same click starts one and opens it", async () => {
    useInboxStore.setState({ chatChannels: {}, chatMessages: {}, chatReads: {} } as any);
    const profiles: any[] = [];
    const h = await mount(bar(rowOf([entry(ANN, "Ann")]), { onOpenProfile: (m: any) => profiles.push(m) }));
    await h.click(h.circle(ANN));
    openedChat.length = 0;
    await h.click(h.q("[data-member-card] .face-card-name")!);
    expect(profiles.map((m) => String(m._id))).toEqual([]);
    expect(openedChat.length).toBe(1);
    expect(openedChat[0]).toMatch(/^\/chat\/\S+$/);
  });
});
