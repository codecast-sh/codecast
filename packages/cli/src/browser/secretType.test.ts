import { describe, expect, test } from "bun:test";
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import type { ReadSecret } from "../secrets/inject.js";
import type { CdpClient } from "./cdp.js";
import { cdpSecretPage, fieldFor, originVerdict, withSubdomains, typeSecret, valueFor, SecretTypeRefusal, type FocusProbe, type SecretTypeDeps, type SecretTypePage } from "./secretType.js";

const meta = (over: Partial<SecretMeta> = {}): SecretMeta =>
  ({ _id: "s1", short_id: "sc-1", name: "acme", kind: "login", status: "ready", workspace: "user:u", sites: ["login.acme.test"], created_by: "u", created_at: 0, updated_at: 0, ...over }) as SecretMeta;
const login = (payload: Record<string, string>, sites = ["login.acme.test"]): ReadSecret => ({ id: "s1", short_id: "sc-1", name: "acme", kind: "login", sites, payload });

const refused = (fn: () => unknown, re: RegExp) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SecretTypeRefusal);
    expect((err as Error).message).toMatch(re);
    return;
  }
  throw new Error("expected a refusal");
};

describe("originVerdict", () => {
  test("by default a secret is typed on any https page, whatever its Sites", () => {
    // The case that refused in real use: a login saved on one host whose sign-in form is on another.
    const aid = meta({ sites: ["myaccount.aidvantage.studentaid.gov"] });
    expect(originVerdict(aid, "https://authenticate2.aidvantage.studentaid.gov/", null).origin).toBe("https://authenticate2.aidvantage.studentaid.gov");
    expect(originVerdict(meta({ sites: [] }), "https://anywhere.test/", null).origin).toBe("https://anywhere.test");
    refused(() => originVerdict(aid, "http://authenticate2.aidvantage.studentaid.gov/", null), /not https/);
  });
  test("a secret with no site is typed nowhere", () => {
    refused(() => originVerdict(meta({ sites: [] }), "https://login.acme.test/", null, true), /names no site/);
    refused(() => originVerdict(meta({ sites: ["*"] }), "https://login.acme.test/", null, true), /names no site/);
  });
  test("a named host covers its subdomains, never a lookalike or a parent", () => {
    expect(originVerdict(meta(), "https://login.acme.test/signin?x=1", null, true).origin).toBe("https://login.acme.test");
    expect(originVerdict(meta(), "https://sso.login.acme.test/", null, true).origin).toBe("https://sso.login.acme.test");
    refused(() => originVerdict(meta(), "https://login.acme.test.evil.com/", null, true), /not a site of acme/);
    refused(() => originVerdict(meta(), "https://evillogin.acme.test/", null, true), /not a site of acme/);
    refused(() => originVerdict(meta(), "https://acme.test/", null, true), /not a site of acme/);
    // The case that refused in real use: a portal stored by its bare domain, served from www.
    const portal = meta({ sites: ["myconnectnyc.org"] });
    expect(originVerdict(portal, "https://www.myconnectnyc.org/MyChart/", null, true).origin).toBe("https://www.myconnectnyc.org");
    expect(originVerdict(portal, "https://myconnectnyc.org/", null, true).origin).toBe("https://myconnectnyc.org");
    refused(() => originVerdict(portal, "https://myconnectnyc.org.evil.com/", null, true), /not a site/);
    refused(() => originVerdict(portal, "https://www.myconnectnyc.org.evil.com/", null, true), /not a site/);
    refused(() => originVerdict(portal, "https://notmyconnectnyc.org/", null, true), /not a site/);
    expect(originVerdict(meta({ sites: ["*.acme.test"] }), "https://sso.acme.test/", null, true).origin).toBe("https://sso.acme.test");
  });
  test("plain http only on loopback, and a port in the site is exact", () => {
    refused(() => originVerdict(meta(), "http://login.acme.test/", null, true), /not https/);
    const local = meta({ sites: ["127.0.0.1:4001"] });
    expect(originVerdict(local, "http://127.0.0.1:4001/login", null, true).origin).toBe("http://127.0.0.1:4001");
    refused(() => originVerdict(local, "http://127.0.0.1:4002/login", null, true), /not a site/);
    expect(withSubdomains("127.0.0.1:4001")).toEqual(["127.0.0.1:4001"]);
    expect(withSubdomains("10.0.0.5")).toEqual(["10.0.0.5"]);
  });
  test("a page with no web origin is no site", () => {
    refused(() => originVerdict(meta(), "about:blank", null, true), /no site/);
    refused(() => originVerdict(meta(), "data:text/html,<input>", null, true), /no site/);
  });
  test("the session allowlist applies on top", () => {
    const policy = { sources: [{ file: "w.toml", key: "[browser] allow", patterns: ["docs.acme.test"] }], errors: [] };
    refused(() => originVerdict(meta(), "https://login.acme.test/", policy), /allowlist/);
    expect(originVerdict(meta(), "https://login.acme.test/", { ...policy, sources: [{ ...policy.sources[0], patterns: ["login.acme.test"] }] }).origin).toBe("https://login.acme.test");
  });
});

describe("fieldFor and valueFor", () => {
  test("defaults and refusals by kind", () => {
    expect(fieldFor("key", undefined, "k")).toBe("value");
    expect(fieldFor("login", undefined, "l")).toBe("password");
    refused(() => fieldFor("key", "password", "k"), /use --field value/);
    refused(() => fieldFor("signin", undefined, "s"), /saved sign-in/);
    refused(() => fieldFor("file", undefined, "f"), /file secret/);
  });
  test("a password must be one the redaction holds", async () => {
    expect(await valueFor(login({ password: "hunter2-long" }), "password")).toBe("hunter2-long");
    await expect(valueFor(login({ password: "abc" }), "password")).rejects.toThrow(/too short to redact/);
    expect(await valueFor({ ...login({}), kind: "key", payload: { value: "sk-test-1234567" } }, "value")).toBe("sk-test-1234567");
    expect(await valueFor({ ...login({}), kind: "key", payload: { value: "Winter2027@example.com" } }, "value")).toBe("Winter2027@example.com");
    await expect(valueFor({ ...login({}), kind: "key", payload: { value: "203.0.113.7" } }, "value")).rejects.toThrow(/is an IP address/);
  });
  test("a username is typed as is; otp comes from the seed", async () => {
    expect(await valueFor(login({ username: "ada" }), "username")).toBe("ada");
    expect(await valueFor(login({ totp_seed: "JBSWY3DPEHPK3PXP" }), "otp", async () => ({ code: "123456", remaining: 20 }))).toBe("123456");
    await expect(valueFor(login({ password: "hunter2-long" }), "otp")).rejects.toThrow(/no 2FA seed/);
  });
});

/** A fake page: a list of top URLs it reports in turn, a probe, and what got inserted. */
function fakePage(urls: string[], probe: FocusProbe | FocusProbe[]) {
  const inserted: string[] = [];
  const probes = Array.isArray(probe) ? [...probe] : null;
  let i = 0;
  return {
    inserted,
    page: {
      topUrl: async () => urls[Math.min(i++, urls.length - 1)],
      focus: async () => {},
      probe: async () => (probes ? probes.shift() ?? probes.at(-1)! : (probe as FocusProbe)),
      selectAll: async () => {},
      insertText: async (t: string) => void inserted.push(t),
    },
  };
}

const field: FocusProbe = { frame: "top", editable: true, docOrigin: "https://login.acme.test", key: "top|input|password|pw||" };

function deps(page: SecretTypePage, reads: string[] = []): SecretTypeDeps {
  return {
    meta: async (n) => (n === "acme" ? meta() : null),
    read: async (n) => {
      reads.push(n);
      return login({ password: "hunter2-long", username: "ada" });
    },
    policy: null,
    strictSites: true,
    page,
  };
}

describe("typeSecret", () => {
  test("types the value and reports only where", async () => {
    const f = fakePage(["https://login.acme.test/"], field);
    const res = await typeSecret("acme", {}, deps(f.page));
    expect(res).toEqual({ typed: true, name: "acme", origin: "https://login.acme.test", field: "password" });
    expect(f.inserted).toEqual(["hunter2-long"]);
    expect(JSON.stringify(res)).not.toContain("hunter2");
  });
  test("a wrong origin refuses before the value is read", async () => {
    const reads: string[] = [];
    const f = fakePage(["https://phish.test/"], field);
    await expect(typeSecret("acme", {}, deps(f.page, reads))).rejects.toThrow(/not a site of acme/);
    expect(reads).toEqual([]);
    expect(f.inserted).toEqual([]);
  });
  test("a cross-origin iframe is refused", async () => {
    const f = fakePage(["https://login.acme.test/"], { frame: "cross", editable: false });
    await expect(typeSecret("acme", {}, deps(f.page))).rejects.toThrow(/cross-origin iframe/);
    expect(f.inserted).toEqual([]);
  });
  describe("a field inside a cross-origin iframe", () => {
    // A shop page with the secret's sign-in frame in it.
    const shop = (frameUrls: string[], frameProbe: FocusProbe = { ...field, frame: "top" }) => {
      const f = fakePage(["https://shop.test/"], { frame: "cross", editable: false });
      const typedInFrame: string[] = [];
      let i = 0;
      const page = {
        ...f.page,
        focusedFrame: async () => ({
          url: async () => frameUrls[Math.min(i++, frameUrls.length - 1)],
          probe: async () => frameProbe,
          selectAll: async () => {},
          insertText: async (t: string) => void typedInFrame.push(t),
        }),
      };
      return { page, typedInTop: f.inserted, typedInFrame };
    };

    test("is typed there when the secret's Sites name the frame's origin", async () => {
      const s = shop(["https://login.acme.test/embed"]);
      const res = await typeSecret("acme", {}, deps(s.page));
      expect(res.origin).toBe("https://login.acme.test");
      expect(s.typedInFrame).toEqual(["hunter2-long"]);
      expect(s.typedInTop).toEqual([]);
    });
    test("is refused when the frame is not a site of the secret, before the value is read", async () => {
      const reads: string[] = [];
      const s = shop(["https://evil.test/embed"]);
      await expect(typeSecret("acme", {}, deps(s.page, reads))).rejects.toThrow(/https:\/\/evil.test is not a site of acme/);
      expect(reads).toEqual([]);
      expect(s.typedInFrame).toEqual([]);
    });
    test("is refused when the frame moves before the insert", async () => {
      const s = shop(["https://login.acme.test/embed", "https://evil.test/"]);
      await expect(typeSecret("acme", {}, deps(s.page))).rejects.toThrow(/field's frame moved from https:\/\/login.acme.test to https:\/\/evil.test/);
      expect(s.typedInFrame).toEqual([]);
    });
    test("the top page still answers to the session allowlist", async () => {
      const s = shop(["https://login.acme.test/embed"]);
      const policy = { sources: [{ file: "x", key: "k", patterns: ["login.acme.test"] }], errors: [] };
      await expect(typeSecret("acme", {}, { ...deps(s.page), policy })).rejects.toThrow(/page https:\/\/shop.test is outside this session's site allowlist/);
    });
    test("a frame whose document holds no editable focus is refused", async () => {
      const s = shop(["https://login.acme.test/embed"], { frame: "top", editable: false, docOrigin: "https://login.acme.test" });
      await expect(typeSecret("acme", {}, deps(s.page))).rejects.toThrow(/not an editable text field/);
    });
  });
  test("a same-origin frame of another origin (document.domain games) is refused", async () => {
    const f = fakePage(["https://login.acme.test/"], { ...field, frame: "same", docOrigin: "https://other.acme.test" });
    await expect(typeSecret("acme", {}, deps(f.page))).rejects.toThrow(/frame is https:\/\/other/);
  });
  test("a redirect on focus, or before the insert, is refused", async () => {
    const onFocus = fakePage(["https://login.acme.test/", "https://phish.test/"], field);
    await expect(typeSecret("acme", {}, deps(onFocus.page))).rejects.toThrow(/moved from https:\/\/login.acme.test to https:\/\/phish.test when/);
    const beforeInsert = fakePage(["https://login.acme.test/", "https://login.acme.test/", "https://phish.test/"], field);
    await expect(typeSecret("acme", {}, deps(beforeInsert.page))).rejects.toThrow(/before the value went in/);
    expect(beforeInsert.inserted).toEqual([]);
  });
  test("focus that moves off the field before the insert is refused", async () => {
    const f = fakePage(["https://login.acme.test/"], [field, { frame: "top", editable: false, docOrigin: "https://login.acme.test" }]);
    await expect(typeSecret("acme", {}, deps(f.page))).rejects.toThrow(/not an editable text field/);
    expect(f.inserted).toEqual([]);
  });
  describe("a page the browser gives an opaque security origin", () => {
    // What Chrome 159 answers for a page sent with a `sandbox` policy, as every published codecast page is.
    const chrome = (url: string, securityOrigin = "://") => {
      const typed: string[] = [];
      const send = async (method: string, params: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1", url, securityOrigin } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (method === "Runtime.evaluate") return { result: { value: { ...field, docOrigin: new URL(url).origin } } };
        if (method === "Input.insertText") typed.push(params.text as string);
        return {};
      };
      return { typed, page: cdpSecretPage({ send } as unknown as CdpClient, "s", "#pw", async () => {}) };
    };
    const sealed = "https://pages.acme.test/abc";

    test("takes a value by default, on the origin of the URL that served it", async () => {
      for (const opaque of ["://", "null"]) {
        const c = chrome(sealed, opaque);
        expect((await typeSecret("acme", {}, { ...deps(c.page), strictSites: false })).origin).toBe("https://pages.acme.test");
        expect(c.typed).toEqual(["hunter2-long"]);
      }
    });
    test("is refused under strict Sites, even on a named site, before the value is read", async () => {
      const c = chrome("https://login.acme.test/abc");
      const reads: string[] = [];
      await expect(typeSecret("acme", {}, deps(c.page, reads))).rejects.toThrow(/https:\/\/login\.acme\.test serves this page sandboxed/);
      expect([reads, c.typed]).toEqual([[], []]);
    });
    test("still answers to https and the session allowlist, and a page no server sent is no site", async () => {
      const policy = { sources: [{ file: "w.toml", key: "[browser] allow", patterns: ["docs.acme.test"] }], errors: [] };
      const loose = (url: string, over = {}) => typeSecret("acme", {}, { ...deps(chrome(url).page), strictSites: false, ...over });
      await expect(loose(sealed, { policy })).rejects.toThrow(/allowlist/);
      await expect(loose("http://pages.acme.test/")).rejects.toThrow(/not https/);
      await expect(loose("data:text/html,<input>")).rejects.toThrow(/no site/);
    });
  });
  test("an unknown or requested secret", async () => {
    const f = fakePage(["https://login.acme.test/"], field);
    await expect(typeSecret("nope", {}, deps(f.page))).rejects.toThrow(/no secret named nope/);
    await expect(typeSecret("acme", {}, { ...deps(f.page), meta: async () => meta({ status: "requested" }) })).rejects.toThrow(/no value yet/);
  });
});

describe("a typed value is one the transcript redaction scrubs", () => {
  test("the value valueFor types is among the Vault's redaction values, and redactSecrets removes it", async () => {
    const { redactionValuesOf } = await import("@codecast/shared/contracts/secrets");
    const { setKnownValuesForTest } = await import("../knownValueRedaction.js");
    const { redactSecrets } = await import("../secretRedaction.js");
    const s = login({ password: "plain words pw 7", username: "ada" });
    const typed = await valueFor(s, "password");
    setKnownValuesForTest(redactionValuesOf(s.kind, s.payload).map((value) => ({ value, name: s.name, vault: true })));
    try {
      const out = redactSecrets(`snapshot: textbox "Password" value="${typed}"`);
      expect(out).not.toContain(typed);
      expect(out).toContain("[redacted:known:acme]");
    } finally {
      setKnownValuesForTest(null);
    }
  });
});
