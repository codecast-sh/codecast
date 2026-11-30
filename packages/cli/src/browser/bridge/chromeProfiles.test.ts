import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserOfRef, describeProfile, extensionProfiles, matchProfile, pickBridgeProfile, profileRef, unconnectedLastUsed } from "./chromeProfiles";
import { BRIDGE_EXTENSION_ID } from "./protocol";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

type Ext = "enabled" | "disabled" | "none";

/** A Chrome user-data dir: Local State naming the profiles, and Secure Preferences per profile. */
function chromeRoot(profiles: Record<string, { name: string; email?: string; ext: Ext }>, lastUsed: string): string {
  const root = mkdtempSync(join(tmpdir(), "cast-chrome-profiles-"));
  roots.push(root);
  const info_cache: Record<string, unknown> = {};
  for (const [dir, p] of Object.entries(profiles)) {
    info_cache[dir] = { name: p.name, user_name: p.email ?? "" };
    mkdirSync(join(root, dir));
    const settings = p.ext === "none" ? {} : { [BRIDGE_EXTENSION_ID]: { location: 7, disable_reasons: p.ext === "disabled" ? [1] : [] } };
    writeFileSync(join(root, dir, "Secure Preferences"), JSON.stringify({ extensions: { settings } }));
  }
  writeFileSync(join(root, "Local State"), JSON.stringify({ profile: { info_cache, last_used: lastUsed } }));
  return root;
}

/** The profiles as found on a machine with only Chrome installed. */
const chromeOnly = (chrome: string | null) => extensionProfiles({ chrome });

describe("the Chrome profile the bridge uses", () => {
  // Alex's case (2026-10-29): Chrome's last-used profile has no extension,
  // so a pairing page opened without a profile became chrome-extension://invalid.
  test("skips a last-used profile without the extension", () => {
    const found = chromeOnly(chromeRoot({
      Default: { name: "Personal", ext: "none" },
      "Profile 2": { name: "Work", email: "a@work.com", ext: "enabled" },
    }, "Default"));
    expect(found.known).toBe(true);
    expect(found.withExtension.map((p) => p.dir)).toEqual(["Profile 2"]);
    expect(pickBridgeProfile(found)?.dir).toBe("Profile 2");
  });

  test("a disabled extension does not count", () => {
    const found = chromeOnly(chromeRoot({
      Default: { name: "Personal", ext: "disabled" },
      "Profile 1": { name: "Work", ext: "none" },
    }, "Default"));
    expect(found.withExtension).toEqual([]);
    expect(pickBridgeProfile(found)).toBeNull();
  });

  test("several profiles: pinned first, then last used, then directory order", () => {
    const root = chromeRoot({
      Default: { name: "Personal", ext: "enabled" },
      "Profile 2": { name: "Work", ext: "enabled" },
      "Profile 10": { name: "Side", ext: "enabled" },
    }, "Profile 10");
    const found = chromeOnly(root);
    expect(pickBridgeProfile(found, "Profile 2")?.dir).toBe("Profile 2");
    expect(pickBridgeProfile(found)?.dir).toBe("Profile 10");
    // A pin to a profile that lost the extension falls through.
    expect(pickBridgeProfile(found, "Profile 7")?.dir).toBe("Profile 10");
    const noLastUsed = { ...found, withExtension: found.withExtension.filter((p) => !p.lastUsed) };
    expect(pickBridgeProfile(noLastUsed)?.dir).toBe("Default");
  });

  test("no readable profile list is unknown, not empty", () => {
    expect(chromeOnly(null).known).toBe(false);
    expect(chromeOnly(join(tmpdir(), "no-such-chrome-root")).known).toBe(false);
  });

  test("--profile matches a name, an email or a directory", () => {
    const found = chromeOnly(chromeRoot({
      Default: { name: "Personal", ext: "none" },
      "Profile 2": { name: "Work", email: "a@work.com", ext: "enabled" },
    }, "Default"));
    expect(matchProfile(found.all, "work")?.dir).toBe("Profile 2");
    expect(matchProfile(found.all, "A@WORK.COM")?.dir).toBe("Profile 2");
    expect(matchProfile(found.all, "profile 2")?.dir).toBe("Profile 2");
    expect(matchProfile(found.all, "nope")).toBeNull();
  });
});

describe("the profile a Pair click means while another is connected", () => {
  const found = () => chromeOnly(chromeRoot({
    Default: { name: "Personal", ext: "enabled" },
    "Profile 14": { name: "Team", ext: "enabled" },
  }, "Profile 14"));

  // Dev's case (2026-11-18): Default was connected, the setup page in a
  // second profile pressed Pair, and setup re-pinned Default and said Ready.
  test("the last-used profile, when it is not connected yet", () => {
    expect(unconnectedLastUsed(found(), (p) => p.dir === "Default")?.dir).toBe("Profile 14");
  });

  test("nothing when the last-used profile is already connected", () => {
    expect(unconnectedLastUsed(found(), () => true)).toBeNull();
  });
});

describe("Brave and Edge beside Chrome", () => {
  test("the extension only in Brave: Brave's profile is the bridge's, named brave:<dir>", () => {
    const found = extensionProfiles({
      chrome: chromeRoot({ Default: { name: "Personal", ext: "none" } }, "Default"),
      brave: chromeRoot({ Default: { name: "Jamie", ext: "enabled" } }, "Default"),
    });
    expect(found.all.map(profileRef)).toEqual(["Default", "brave:Default"]);
    const chosen = pickBridgeProfile(found);
    expect(chosen && { browser: chosen.browser, dir: chosen.dir, ref: profileRef(chosen) }).toEqual({ browser: "brave", dir: "Default", ref: "brave:Default" });
    expect(describeProfile(chosen!)).toBe(`"Jamie" (Brave, Default)`);
  });

  test("the same directory in two browsers: the pin tells them apart, and Chrome wins a tie", () => {
    const found = extensionProfiles({
      chrome: chromeRoot({ Default: { name: "Personal", ext: "enabled" } }, "Default"),
      edge: chromeRoot({ Default: { name: "Work", ext: "enabled" } }, "Default"),
    });
    expect(pickBridgeProfile(found)?.browser).toBe("chrome");
    expect(pickBridgeProfile(found, "edge:Default")?.browser).toBe("edge");
    // A pin written before other browsers names a Chrome profile.
    expect(pickBridgeProfile(found, "Default")?.browser).toBe("chrome");
    expect(matchProfile(found.all, "edge:default")?.name).toBe("Work");
    expect(matchProfile(found.all, "work")?.browser).toBe("edge");
  });

  test("a stored name says its browser; a bare one is Chrome's", () => {
    expect(browserOfRef("brave:Profile 2")).toBe("brave");
    expect(browserOfRef("Profile 2")).toBe("chrome");
    expect(browserOfRef(undefined)).toBe("chrome");
    expect(browserOfRef("opera:Default")).toBe("chrome");
  });

  test("unpinned, a last-used profile in Brave does not pull the bridge away from Chrome's profile with the extension", () => {
    const found = extensionProfiles({
      chrome: chromeRoot({ Default: { name: "Personal", ext: "none" }, "Profile 3": { name: "Work", ext: "enabled" } }, "Default"),
      brave: chromeRoot({ Default: { name: "Jamie", ext: "enabled" } }, "Default"),
    });
    expect(profileRef(pickBridgeProfile(found)!)).toBe("Profile 3");
  });

  test("Chrome connected, Pair pressed from Brave's setup page: Brave's profile is the one to pair", () => {
    const found = extensionProfiles({
      chrome: chromeRoot({ Default: { name: "Personal", ext: "enabled" } }, "Default"),
      brave: chromeRoot({ Default: { name: "Jamie", ext: "enabled" } }, "Default"),
    });
    expect(profileRef(unconnectedLastUsed(found, (p) => profileRef(p) === "Default")!)).toBe("brave:Default");
  });

  test("no browser installed is unknown", () => {
    expect(extensionProfiles({}).known).toBe(false);
  });
});
