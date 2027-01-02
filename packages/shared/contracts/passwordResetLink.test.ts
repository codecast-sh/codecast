import { expect, test } from "bun:test";
import { passwordResetPath, readPasswordResetLink } from "./passwordResetLink";

test("a reset link round-trips an address with a plus and keeps everything in the fragment", () => {
  const link = { email: "ada+dev@example.com", code: "X9Y8Z7" };
  const url = new URL(passwordResetPath(link), "https://codecast.sh");
  expect(url.pathname).toBe("/reset-password");
  expect(url.search).toBe("");
  expect(readPasswordResetLink(url.hash)).toEqual(link);
});

test("a link missing either half reads as nothing", () => {
  expect(readPasswordResetLink("")).toBeNull();
  expect(readPasswordResetLink("#email=a%40b.c")).toBeNull();
  expect(readPasswordResetLink("#token=X9Y8Z7")).toBeNull();
});
