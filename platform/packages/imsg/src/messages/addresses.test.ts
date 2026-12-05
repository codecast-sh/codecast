import { expect, test } from "bun:test";
import { canonicalAddress, normalizeEmail, normalizePhone } from "./addresses";

test("phones become E.164, ten digits are US", () => {
  expect(normalizePhone("(555) 123-0001")).toBe("+15551230001");
  expect(normalizePhone("1 555 123 0001")).toBe("+15551230001");
  expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
  expect(normalizePhone("12345")).toBeNull();
});

test("emails are lowercased, anything else is null", () => {
  expect(normalizeEmail(" Bob@Example.com ")).toBe("bob@example.com");
  expect(normalizeEmail("bob")).toBeNull();
  expect(canonicalAddress("Bob@Example.com")).toBe("bob@example.com");
  expect(canonicalAddress("555-123-0001")).toBe("+15551230001");
  expect(canonicalAddress("Alex")).toBeNull();
});
