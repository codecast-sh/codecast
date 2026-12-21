// The 10s command poll posts the full heartbeat route. While the command
// subscription can deliver, that call only repeats what the subscription and
// the 30s beat already hand over, so it is skipped; whenever either is down it
// must run, or a web-started session waits for the next 30s beat.
import { describe, expect, test } from "bun:test";
import { shouldPollCommands } from "./commandPoll";

describe("shouldPollCommands", () => {
  test("skips the poll while the socket is up and the command subscription is attached", () => {
    expect(shouldPollCommands({ socketConnected: true, commandSubscriptionLive: true })).toBe(false);
  });

  test("polls while the socket is down", () => {
    expect(shouldPollCommands({ socketConnected: false, commandSubscriptionLive: true })).toBe(true);
  });

  test("polls before the subscription attaches and after an error tears it down", () => {
    expect(shouldPollCommands({ socketConnected: true, commandSubscriptionLive: false })).toBe(true);
  });

  test("polls at boot, before either is known", () => {
    expect(shouldPollCommands({ socketConnected: false, commandSubscriptionLive: false })).toBe(true);
  });
});
