import { expect, test } from "bun:test";
import { translate } from "@codecast/shared/i18n";
import { leavingNotices, loginsFrom, loginsFromWords, type LoginMachine } from "./loginNotices";

const t = (m: string, v?: any) => translate("en", m, v);
const now = new Date(2027, 0, 5, 15, 0).getTime();
const box = (n: number, online = true): LoginMachine => ({ device_id: `box-${n}`, label: `Linux - ${n}`, display_name: `Worker ${n}`, platform: "linux", is_remote: true, online });
const leaving = { login: "codex", since: 1, at: new Date(2027, 0, 6, 14, 10).getTime(), machines: ["box-1", "box-2", "box-3"] };
const mac = (over: Partial<LoginMachine> = {}): LoginMachine => ({ device_id: "mac-1", label: "macOS - one", display_name: "Main Mac", platform: "darwin", is_remote: false, online: true, login_report: { leaving: [leaving], refused: [] }, ...over });
const words = (d: LoginMachine, boxes = [box(1), box(2), box(3)], at = now) => leavingNotices(d, [d, ...boxes], at, t)[0]!.words;
const press = (says: "remove" | "keep") => ({ login_answers: [{ login: "codex", since: 1, says, at: 2 }] });

test("it says what is signed out, how many machines lose it and when, in the reader's time", () => {
  expect(words(mac())).toMatch(/^Codex is signed out on this Mac and will be removed from 3 machines tomorrow at (2:10\sPM|14:10)$/);
  expect(words(mac({ platform: "linux", login_report: { leaving: [{ ...leaving, machines: [], unnamed: 1 }], refused: [] } }))).toStartWith("Codex is signed out on this computer and will be removed from 1 machine tomorrow");
});

test("a press shows at once, and while the Mac is away the line says it waits for it", () => {
  expect(words(mac(press("remove")))).toBe("Codex is signed out on this Mac and is being removed from 3 machines");
  expect(words(mac({ ...press("remove"), online: false }))).toBe("Codex is signed out on this Mac and will be removed from 3 machines once it is back online");
  expect(words(mac(press("keep")))).toBe("Codex stays on 3 machines");
  expect(words(mac({ ...press("keep"), online: false }))).toBe("Codex stays on 3 machines. This Mac is told once it is back online");
  expect(leavingNotices(mac(press("keep")), [], now, t)[0]!.answered).toBe("keep");
  expect(leavingNotices(mac({ login_answers: [{ login: "codex", since: 0, says: "keep", at: 2 }] }), [], now, t)[0]!.answered).toBeUndefined();
});

test("past the time, the line says what the removal waits for", () => {
  expect(words(mac(), undefined, leaving.at + 1)).toBe("Codex is signed out on this Mac and is being removed from 3 machines");
  expect(words(mac({ online: false }), undefined, leaving.at + 1)).toEndWith("once it is back online");
  expect(words(mac(), [box(1, false), box(2, false), box(3, false)], leaving.at + 1)).toEndWith("will be removed from 3 machines once they wake");
});

test("the review names the machines, what stays, and what wakes later", () => {
  const d = mac({ login_report: { leaving: [{ ...leaving, stays: ["box-10"] }], refused: [] } });
  const [n] = leavingNotices(d, [d, box(1), box(2, false), box(3), box(10)], now, t);
  expect(n!.review).toMatchObject({ name: "Remove Codex now", subject: "Signed out on Main Mac", confirm: "Remove now", figures: [{ value: "3" }] });
  expect(n!.review.rows).toMatchObject([
    { k: "Goes from", list: ["Worker 1", "Worker 2", "Worker 3"] }, { k: "Stays on", list: ["Worker 10"] },
    { k: "Asleep", v: "1 loses it when it wakes" }, { k: "To undo" },
  ]);
  const keys = mac({ login_report: { leaving: [{ ...leaving, login: "provider-keys" }], refused: [] } });
  expect(leavingNotices(keys, [keys], now, t)[0]!.review.rows).toContainEqual({ k: "Also goes", v: "Keys set on those machines", tone: "warn" });
});

test("a machine names the Mac its logins come from, never an id", () => {
  const refused = (login: string, on_record: string, at = 1) => ({ login, machine: "box-1", on_record, at });
  const one = mac({ login_report: { leaving: [], refused: [refused("gh", "mac-2"), refused("codex", "mac-2"), refused("aws", "gone-mac-id"), { ...refused("pi", "mac-2"), machine: "box-2" }] } });
  const two = mac({ device_id: "mac-2", display_name: "Second Mac", login_report: undefined });
  const from = loginsFrom("box-1", [one, two, box(1)]);
  expect(from.map((x) => loginsFromWords(x, t))).toEqual(["Codex, GitHub CLI from Second Mac", "AWS from another computer of yours"]);
  expect(JSON.stringify(from)).not.toContain("gone-mac-id");
  // Two reports about one login: the later one is how it stands.
  const back = mac({ device_id: "mac-2", display_name: "Second Mac", login_report: { leaving: [], refused: [refused("gh", "mac-1", 9)] } });
  expect(loginsFrom("box-1", [one, back]).find((x) => x.logins.includes("GitHub CLI"))!.from).toBe("Main Mac");
});
