import { expect, test } from "bun:test";
import { dispatchActionWords } from "../dispatchRefusal";

test("the failure toast names what the person pressed", () => {
  expect(dispatchActionWords("sendMessage")).toBe("Send message");
  expect(dispatchActionWords("keepTemporary")).toBe("Keep");
  expect(dispatchActionWords("setTemporaryIdle")).toBe("Idle limit");
});
