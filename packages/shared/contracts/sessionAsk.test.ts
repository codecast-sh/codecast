import { describe, expect, test } from "bun:test";
import { explainAskFailure } from "./sessionAsk";

// 281 asks failed with "retry in a moment" over two weeks, including ones no
// retry could fix (an empty credit balance); agents retried, then dumped the
// whole transcript to a file. Each failure now says whether to retry and names
// the read that works without the model.
describe("explainAskFailure", () => {
  test("a transient model failure says to retry soon", () => {
    const out = explainAskFailure("The model did not answer (the model API answered 529: Overloaded)", "jx7abcd");
    expect(out).toContain("retry in about 30 s");
    expect(out).toContain("cast read jx7abcd -n 20");
  });

  test("a billing refusal says it is the server's model account and to try later", () => {
    const out = explainAskFailure("The model did not answer (the model API answered 400: Your credit balance is too low)", "jx7abcd");
    expect(out).toContain("codecast server's model account");
    expect(out).toContain("maintainers have been told");
    expect(out).toContain("needs the server fixed; try again later");
    expect(out).toContain("cast read jx7abcd -n 20");
    expect(out).toContain('cast read jx7abcd --grep "<text>"');
    expect(out).not.toContain("Retrying will not help");
    expect(out).not.toContain("retry in about");
    expect(out).toContain("not yours or your team's");
  });

  test("other permanent failures still say retrying will not help", () => {
    for (const msg of [
      "The model did not answer (the model API answered 401: invalid x-api-key)",
      "The model refused the request",
      "The prompt is too long",
    ]) {
      const out = explainAskFailure(msg, "jx7abcd");
      expect(out).toContain("Retrying will not help; cast read jx7abcd -n 20");
      expect(out).not.toContain("model account");
    }
  });

  test("the hourly cap names the fallback", () => {
    expect(explainAskFailure("You have asked a lot this hour. Try again in 12 min", "jx7abcd")).toContain("Meanwhile cast read jx7abcd -n 20");
  });

  test("access refusals say why and what to do", () => {
    expect(explainAskFailure("No session found for that id", "jx7abcd")).toContain("cast sessions jx7abcd");
    expect(explainAskFailure("You do not have access to that session", "jx7abcd")).toContain("private to its owner");
  });

  test("a CLI timeout reads as transient", () => {
    expect(explainAskFailure("Request to https://x/cli/read/ask timed out after 300000ms (backend may be overloaded)", "jx7abcd")).toContain("retry in about 30 s");
  });

  test("text a newer server already explained passes through", () => {
    const once = explainAskFailure("The model did not answer (the model call timed out)", "jx7abcd");
    expect(explainAskFailure(once, "jx7abcd")).toBe(once);
  });
});
