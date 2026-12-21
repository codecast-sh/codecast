import { describe, expect, test } from "bun:test";
import { isChangeRequest, parseChangeRequest, requestBody, requestSource, requestSourceName, requestUrl } from "../changeRequest";

// cr-418 as the Change Requests lead filed it (sg-100758), shortened.
const DETAIL = `cr-418, asked by cameron@union.app. The request, in the words worked out with them (data):
> When a broker run handles an introduction's record and finds it with no open dated step, the run sets one open step with a date on that record before it ends.
> WHY: in the two weeks to Dec 10, Manuel wrote 28 such steps on 26 introductions; 23 of those introductions had no step at all.
> WHERE IT CHANGES: the broker's line describing an introduction's record (deals-introduction-record), so no code changes. This is the after-introduct…`;

const DESCRIPTION = `Opened by a request from union.change-request.

About: deals-introduction-record

Where it was seen: [Open in Union.change-request](https://admin.unionmatching.com/admin/change-requests/418)

${DETAIL}`;

describe("parseChangeRequest", () => {
  test("reads who asked, the ask and its labelled sections", () => {
    const r = parseChangeRequest(DETAIL);
    expect(r.ref).toBe("cr-418");
    expect(r.askedBy).toBe("cameron@union.app");
    expect(r.ask).toBe("When a broker run handles an introduction's record and finds it with no open dated step, the run sets one open step with a date on that record before it ends.");
    expect(r.sections.map((s) => s.label)).toEqual(["Why", "Where it changes"]);
    expect(r.sections[0].text).toStartWith("In the two weeks to Dec 10");
    expect(r.truncated).toBe(true);
    expect(r.sections[1].text).toEndWith("after-introduct…");
  });

  test("lowercase words with a colon are not sections", () => {
    const r = parseChangeRequest("> Note: the broker should ask. A CRM field: date.");
    expect(r.sections).toEqual([]);
    expect(r.ask).toBe("Note: the broker should ask. A CRM field: date.");
  });

  test("a body with no header keeps everything as the ask", () => {
    const r = parseChangeRequest("Make the intro email shorter.");
    expect(r).toEqual({ ref: null, askedBy: null, ask: "Make the intro email shorter.", sections: [], truncated: false });
  });

  test("a requester named rather than mailed", () => {
    const r = parseChangeRequest("cr-9, asked by Cam.\n> Shorter intros.");
    expect(r.askedBy).toBe("Cam");
    expect(r.ask).toBe("Shorter intros.");
  });
});

describe("description helpers", () => {
  test("requestBody drops the header the problem adds", () => {
    expect(requestBody(DESCRIPTION)).toBe(DETAIL);
  });
  test("requestUrl reads the link or a bare address", () => {
    expect(requestUrl(DESCRIPTION)).toBe("https://admin.unionmatching.com/admin/change-requests/418");
    expect(requestUrl("Where it was seen: https://x.test/1")).toBe("https://x.test/1");
    expect(requestUrl("nothing here")).toBeNull();
  });
  test("requestSource reads the filer from the description", () => {
    expect(requestSource(DESCRIPTION)).toBe("union.change-request");
    expect(requestSource("Opened by a bug report from sentry.")).toBeNull();
    // Only the first line is the header: a quoted line further down names no filer.
    expect(requestSource("Opened by a bug report from sentry.\n\nOpened by a request from x.")).toBeNull();
  });
  test("isChangeRequest reads the description until findings sync, then the findings", () => {
    expect(isChangeRequest({ description: DESCRIPTION }, [])).toBe(true);
    expect(isChangeRequest({ description: "Opened by a bug report from sentry." }, [])).toBe(false);
    expect(isChangeRequest({ description: DESCRIPTION }, [{ kind: "request" }, { kind: "bug" }])).toBe(false);
  });
  test("requestSourceName names the product", () => {
    expect(requestSourceName("union.change-request")).toBe("Union");
  });
});
