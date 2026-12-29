import { expect, test } from "bun:test";
import { codexSignInLedger, codexSignInPlaceOf } from "../codexSignInLedger";
import { ledgerLines } from "../roleOnline";
import { assertGlance } from "./glance";

test("signing in over a login says it ends that login on every machine, on the web and in the phone's alert", () => {
  const l = codexSignInLedger({ machine: "MacBook", account: "alex@acme.dev", replaces: "login", place: "there" });
  assertGlance(l);
  expect(l.alert).toBe("Ends the login in use");
  expect(l.subject).toBe("MacBook · alex@acme.dev");
  expect(l.pick!.options.map(codexSignInPlaceOf)).toEqual(["there", "code"]);
  const phone = ledgerLines(codexSignInLedger({ machine: "MacBook", replaces: "login" }));
  expect(phone).toEqual(["Ends the login in use", "Ends on: Every machine that has it", "Each of them: Needs the new login", "Undo: None"]);
});

test("over an API key it says what changes, and claims to end no login", () => {
  const l = codexSignInLedger({ machine: "acme-linux", replaces: "api_key" });
  assertGlance(l);
  expect(l.shift).toEqual(["API key", "ChatGPT plan"]);
  expect(l.pick).toBeUndefined();
  expect(ledgerLines(l).join(" ")).not.toContain("Ends");
});
