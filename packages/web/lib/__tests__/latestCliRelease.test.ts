import { afterEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { behindRelease, fetchLatest, newestRelease } from "../latestCliRelease";
import { replaceGlobals } from "../../test-helpers/globals";

describe("fetchLatest on the phone, whose fetch throws at once on a relative URL", () => {
  it("a fetch that throws is a failed read, and the next one reads the manifest by its full address", async () => {
    let refuse = true;
    const asked: string[] = [];
    const restore = replaceGlobals({
      document: undefined,
      fetch: (url: string) => {
        asked.push(url);
        if (refuse || !/^https?:/.test(url)) throw new Error(`Invalid URL: ${url}`);
        return Promise.resolve(new Response(JSON.stringify({ version: "1.1.310" })));
      },
    });
    try {
      expect(await fetchLatest()).toBeNull();
      refuse = false;
      expect(await fetchLatest()).toBe("1.1.310");
      expect(asked).toEqual(["https://dl.codecast.sh/latest.json", "https://dl.codecast.sh/latest.json"]);
    } finally {
      restore();
    }
  });
});

describe("behindRelease (Settings > Daemon, ct-102439)", () => {
  it("compares the running version to the manifest's release by number", () => {
    expect(behindRelease("1.1.300", "1.1.305")).toBe(true);
    expect(behindRelease("1.1.99", "1.1.100")).toBe(true);
    expect(behindRelease("1.1.305", "1.1.305")).toBe(false);
    expect(behindRelease("1.1.306", "1.1.305")).toBe(false);
  });

  it("calls nothing behind before the manifest is read, or for a version that is not a release", () => {
    expect(behindRelease("1.1.300", null)).toBe(false);
    expect(behindRelease(undefined, "1.1.305")).toBe(false);
    expect(behindRelease("dev", "1.1.305")).toBe(false);
  });
});

describe("newestRelease (what Settings > Daemon's Update sends)", () => {
  it("a window's kept read older than the device's own check sends the device's, so the request is not cleared", () => {
    expect(newestRelease("1.1.305", "1.1.310")).toBe("1.1.310");
    expect(newestRelease("1.1.310", "1.1.305")).toBe("1.1.310");
    expect(newestRelease("1.1.100", "1.1.99")).toBe("1.1.100");
  });

  it("skips what is no release, and names none when nothing is", () => {
    expect(newestRelease("1.1.305", undefined)).toBe("1.1.305");
    expect(newestRelease(null, "1.1.305")).toBe("1.1.305");
    expect(newestRelease("dev", "1.1.305")).toBe("1.1.305");
    expect(newestRelease(undefined, null)).toBeNull();
  });
});

describe("requestDeviceUpdate", () => {
  const before = useInboxStore.getState().machineRoster;
  afterEach(() => useInboxStore.setState({ machineRoster: before } as any));

  it("paints the release it names on the roster row", () => {
    useInboxStore.setState({ machineRoster: [{ device_id: "mac", cli_version: "1.1.300" }] } as any);
    void useInboxStore.getState().requestDeviceUpdate("mac", "1.1.305").catch(() => {});
    expect((useInboxStore.getState().machineRoster as any[])[0]).toMatchObject({ update_state: "requested", update_requested_version: "1.1.305" });
  });
});
