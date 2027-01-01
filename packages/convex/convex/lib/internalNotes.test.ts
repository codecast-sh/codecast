import { expect, test } from "bun:test";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { agentWordsPreview } from "./notifPreview";
import { withoutPassedTurns } from "./settlePasses";

const note = "[internal]Waiting on the second worker.[/internal]";

test("an alert never quotes the agent's working note", () => {
  expect(agentWordsPreview({ role: "assistant", content: note })).toBeNull();
  expect(agentWordsPreview({ role: "assistant", content: "The import failed." })).toBe("The import failed.");
});

test("the settle check reads past a working note to what was said before it", () => {
  const left = withoutPassedTurns([{ role: "assistant", content: note }, { role: "assistant", content: "The import is fixed." }, { role: "user", content: "fix the import" }]);
  expect(left.map((m) => m.content)).toEqual(["", "The import is fixed.", "fix the import"]);
});

test("a working note and a pass in one message are neither quoted nor read as the last word", () => {
  const both = `${note}\n\n[pass]`;
  expect(agentWordsPreview({ role: "assistant", content: both })).toBeNull();
  const wake = formatSessionMessage("jx7bm3n", "Checks are green.", { intent: "inform" });
  const left = withoutPassedTurns([{ role: "assistant", content: both }, { role: "user", content: wake }, { role: "assistant", content: "The import is fixed." }]);
  expect(left.map((m) => m.content)).toEqual(["The import is fixed."]);
});
