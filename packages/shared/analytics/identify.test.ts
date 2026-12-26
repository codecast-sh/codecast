import { describe, expect, test } from "bun:test";
import { identifyTraits } from "./identify";

describe("identifyTraits", () => {
  const user = { email: "mia.cole@example.dev", name: "Mia", github_username: "miac" };
  test("shows the address unless the person hides it", () => {
    expect(identifyTraits(user)).toEqual({ email: "mia.cole@example.dev", name: "Mia", github_username: "miac" });
    expect(identifyTraits({ ...user, hide_email: true })).toEqual({ name: "Mia", github_username: "miac" });
  });
  test("a name that is the address goes with it", () => {
    expect(identifyTraits({ email: "mia.cole@example.dev", name: "Mia.Cole@example.dev", hide_email: true })).toEqual({});
    expect(identifyTraits({ email: "mia.cole@example.dev", name: "mia.cole@example.dev" }).name).toBe("mia.cole@example.dev");
  });
});
