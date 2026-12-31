import { expect, test } from "bun:test";
import { dmKeyFor, MAX_VOICE_WATCH_ROOMS, sessionDmKeyFor } from "@codecast/shared/chat";
import { voiceWatchRooms } from "./voiceWatch";

const session = (i: number) => ({ id: `a${String(i).padStart(3, "0")}`, at: 1_000 + i, key: sessionDmKeyFor("t", ["me", "x"], `s${i}`) });
const person = (i: number) => ({ id: `z${String(i).padStart(3, "0")}`, at: i, key: dmKeyFor("t", ["me", `p${i}`]) });
const watch = (rows: { id: string; at: number; key: string }[], inUse?: string) =>
  voiceWatchRooms(
    rows.map((r) => ({ channel_id: r.id, sort_at: r.at })),
    Object.fromEntries(rows.map((r) => [r.id, { _id: r.id, kind: "dm", dm_key: r.key }])),
    (channel) => channel._id === inUse,
  );
const many = Array.from({ length: MAX_VOICE_WATCH_ROOMS + 10 }, (_, i) => i);

test("a teammate's DM is watched behind more busy session DMs than the server watches", () => {
  const rooms = watch([...many.map(session), person(1)]);
  expect(rooms).toContain("z001");
  expect(rooms.length).toBe(MAX_VOICE_WATCH_ROOMS);
});

test("with more people than the server watches, the ones I talked to last are kept", () => {
  const rooms = watch(many.map(person));
  expect(rooms).toEqual(many.slice(-MAX_VOICE_WATCH_ROOMS).map((i) => person(i).id));
});

test("a new line in a watched room leaves the list as it was", () => {
  const rows = [1, 2, 3].map(person);
  expect(watch([{ ...rows[0], at: 99 }, rows[1], rows[2]])).toEqual(watch(rows));
});

test("channels are not watched", () => {
  expect(voiceWatchRooms([{ channel_id: "c", sort_at: 1 }], { c: { _id: "c", kind: "public" } })).toEqual([]);
});

test("the room the walkie is in keeps its place behind any number of newer rooms", () => {
  const rows = many.map(person);
  expect(watch(rows)).not.toContain(rows[0].id);
  expect(watch(rows, rows[0].id)).toContain(rows[0].id);
});
