// notificationHref is the one destination rule the bell, the /notifications
// page and "Open in new tab" share (ct-108037): a conversation-only row lands
// on the conversation's own address, never /inbox.
import { describe, expect, test } from "bun:test";
import { notificationHref } from "../notificationTypes";

describe("notificationHref", () => {
  test("a conversation-only notification opens /conversation/<id>", () => {
    expect(notificationHref({ conversation_id: "jd7conv" })).toBe("/conversation/jd7conv");
  });
  test("a deep link wins over everything", () => {
    expect(notificationHref({ link: "/org?proposal=op-1", entity_type: "task", entity_id: "ct-1", conversation_id: "jd7conv" })).toBe("/org?proposal=op-1");
  });
  test("an entity route wins over the conversation", () => {
    const href = notificationHref({ entity_type: "task", entity_id: "ct-1", conversation_id: "jd7conv" });
    expect(href).not.toBe("/conversation/jd7conv");
    expect(href).not.toBe("/inbox");
  });
  test("nothing to open falls back to /inbox", () => {
    expect(notificationHref({})).toBe("/inbox");
  });
});
