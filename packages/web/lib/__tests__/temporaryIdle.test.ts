import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { idleChangeEffect } from "../temporaryIdle";

const ID = "k17temporaryconversationid000000";
const HOUR = 3_600_000;
const now = 1_800_000_000_000;
const setup = (settings: unknown) => useInboxStore.setState({
  temporarySessions: { [ID]: { _id: ID, phase: "active", created_at: now - 10 * HOUR } },
  sessions: { [ID]: { _id: ID, updated_at: now - 5 * HOUR } },
  temporarySettings: settings,
} as any);

describe("what a shorter idle limit does to the running sessions", () => {
  beforeEach(() => setup(null));

  it("is not known before the person's own limit has loaded: the default is no answer", () => {
    expect(idleChangeEffect(4 * HOUR, now)).toBeNull();
  });

  it("counts the sessions a shorter limit pulls inside the hour, from the limit the person has", () => {
    setup({ idle_ms: 168 * HOUR, default_idle_ms: HOUR });
    expect(idleChangeEffect(4 * HOUR, now)).toEqual({ count: 1, soonest: now - 5 * HOUR + 4 * HOUR });
    expect(idleChangeEffect(24 * HOUR, now)).toEqual({ count: 0, soonest: null });
  });
});
