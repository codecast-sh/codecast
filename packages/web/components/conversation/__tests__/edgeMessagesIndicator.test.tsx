import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EdgeMessagesIndicator } from "../sessionChrome";

const pill = (props: { loading: boolean; onRetry?: () => void }) =>
  renderToStaticMarkup(<EdgeMessagesIndicator dir="up" {...props}>12 earlier messages</EdgeMessagesIndicator>);

test("a failed page is a button that asks again, until it is loading", () => {
  const failed = pill({ loading: false, onRetry: () => {} });
  expect(failed).toContain("<button");
  expect(failed).toContain("data-failed");
  expect(failed).toContain("Try again");
  for (const quiet of [pill({ loading: true, onRetry: () => {} }), pill({ loading: false })]) {
    expect(quiet).not.toContain("<button");
    expect(quiet).toContain("12 earlier messages");
  }
});
