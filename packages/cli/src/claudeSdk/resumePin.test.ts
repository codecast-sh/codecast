import { expect, test } from "bun:test";
import { resumePin } from "./resumePin.js";

const saved = { account: "work", accountPinBy: "task" as const };

test("the server's word on who chose the account wins", () => {
  expect(resumePin({ account: "work", pinBy: "person" }, saved)).toEqual({ account: "work", accountPinBy: "person" });
});

test("an answer that names no pin keeps the one the session started with, for the same account only", () => {
  expect(resumePin({ account: "work" }, saved)).toEqual({ account: "work", accountPinBy: "task" });
  expect(resumePin({ account: "home" }, saved).accountPinBy).toBeUndefined();
  expect(resumePin({}, saved)).toEqual({ account: undefined, accountPinBy: undefined });
});
