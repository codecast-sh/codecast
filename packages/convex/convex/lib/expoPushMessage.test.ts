// Every phone push names the server that sent it, so a phone signed in to
// several servers opens a tap on the right one.
import { describe, expect, test } from "bun:test";
import { buildExpoPushMessage, serverStamp } from "./expoPushMessage";
import { parseRelayMessages } from "./pushRelay";
import { stripPushContent } from "./pushPrivacy";

const OWN = { CONVEX_CLOUD_URL: "https://Convex.Example.com" };
const push = { push_token: "ExponentPushToken[abc]", title: "t", body: "b", data: { type: "session_idle", conversationId: "jx7abc" } };

describe("serverStamp", () => {
  test("is the host of the deployment's own address, lowercase, with its port", () => {
    expect(serverStamp(OWN)).toBe("convex.example.com");
    expect(serverStamp({ CONVEX_CLOUD_ORIGIN: "https://convex.example.com:3210/" })).toBe("convex.example.com:3210");
  });
  test("is null for a deployment that does not know its address", () => {
    expect(serverStamp({})).toBeNull();
    expect(serverStamp({ CONVEX_CLOUD_URL: "not a url" })).toBeNull();
  });
});

describe("buildExpoPushMessage", () => {
  test("carries the server in data beside the ids the app routes on", () => {
    expect(buildExpoPushMessage(push, push, OWN).data).toEqual({ type: "session_idle", conversationId: "jx7abc", server: "convex.example.com" });
  });
  test("a regulated recipient's stripped push carries it too, and still no words", () => {
    const stripped = stripPushContent({ ...push, body: "secret words", data: { ...push.data, server: "someone-elses.test" } }, "proj");
    const message = buildExpoPushMessage(push, stripped, OWN);
    expect(message.data.server).toBe("convex.example.com");
    expect(JSON.stringify(message)).not.toContain("secret words");
  });
  test("a push from a deployment without an address is as before", () => {
    expect(buildExpoPushMessage(push, push, {}).data).toEqual(push.data);
  });
  test("the relay accepts a stamped push from a self-hosted server", () => {
    const message = buildExpoPushMessage(push, stripPushContent(push, null), { CONVEX_CLOUD_URL: "https://convex.example.com:3210" });
    const { to, title, body, data } = message;
    expect(parseRelayMessages({ messages: [{ to, title, body, data }] })).toEqual({ messages: [{ to, title, body, data }] });
  });
});
