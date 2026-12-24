import { describe, expect, test } from "bun:test";
import { pickPeerBrowserDevice, validatePeerBrowserArgv, type PeerBrowserDeviceCandidate } from "./peerBrowser";

describe("validatePeerBrowserArgv", () => {
  test("accepts ordinary page verbs and safe flags", () => {
    expect(validatePeerBrowserArgv(["open", "https://www.upwork.com/nx/wm/client/contracts/45099643"])).toEqual({ ok: true, verb: "open" });
    expect(validatePeerBrowserArgv(["--tab", "upwork", "snapshot", "-i", "-s", "[role=main]"])).toEqual({ ok: true, verb: "snapshot" });
    expect(validatePeerBrowserArgv(["--no-shot", "eval", "location.href"])).toEqual({ ok: true, verb: "eval" });
    expect(validatePeerBrowserArgv(["shot", "--full"])).toEqual({ ok: true, verb: "shot" });
    expect(validatePeerBrowserArgv(["stop"])).toEqual({ ok: true, verb: "stop" });
  });

  test("rejects non-page verbs and dangerous flags", () => {
    expect(validatePeerBrowserArgv([])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["extension", "setup"])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["hosts", "ls"])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["bridge-host"])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["sync", "upwork.com"])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["open", "https://example.com", "--on", "host"])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["shot", "-o", "/Users/cam/.ssh/authorized_keys"])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["shot", "--output=/tmp/evil"])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["stop", "--wipe"])).toMatchObject({ ok: false });
    expect(validatePeerBrowserArgv(["open", "https://example.com\0bad"])).toMatchObject({ ok: false });
  });
});

describe("pickPeerBrowserDevice", () => {
  const now = 1_000_000;
  const onlineWindowMs = 120_000;
  const mk = (overrides: Partial<PeerBrowserDeviceCandidate>): PeerBrowserDeviceCandidate => ({
    device_id: "dev1111111111111",
    label: "Camerons-Mac-mini",
    platform: "darwin",
    last_seen: now - 5_000,
    browser_bridge_ready: true,
    ...overrides,
  });

  test("skips remote devices, team hosts, offline devices, and devices without connected Chrome", () => {
    const devices = [
      mk({ device_id: "aws-team", label: "Union AWS 128GB", platform: "linux", team_host: { key: "k", linux_user: "cam" } }),
      mk({ device_id: "aws-remote", label: "Cloud Linux", platform: "linux", is_remote: true }),
      mk({ device_id: "mac-off", label: "Old Mac", last_seen: now - 300_000 }),
      mk({ device_id: "mac-no-ext", label: "No Ext Mac", browser_bridge_ready: false }),
      mk({ device_id: "mac-revoked", label: "Revoked Mac", peer_browser_off: true }),
      mk({ device_id: "mac-live", label: "Camerons-Mac-mini", last_seen: now - 10_000 }),
    ];
    const picked = pickPeerBrowserDevice(devices, now, { onlineWindowMs, excludeDeviceId: "aws-team" });
    expect(picked).toMatchObject({ ok: true, device: { device_id: "mac-live" }, sameTailnet: false });
  });

  test("prefers a desktop on the same Tailscale user when requester has tailnet", () => {
    const reqTailnet = { ip: "100.64.0.10", name: "aws.ts.net", ts_user_id: "u-42", bindable: true };
    const devices = [
      mk({ device_id: "mac-fresher", label: "Mac No TS", last_seen: now - 1_000 }),
      mk({
        device_id: "mac-ts",
        label: "Mac TS",
        last_seen: now - 20_000,
        tailnet: { ip: "100.64.0.20", name: "mac.ts.net", ts_user_id: "u-42", bindable: true },
      }),
    ];
    const picked = pickPeerBrowserDevice(devices, now, { onlineWindowMs, requesterTailnet: reqTailnet });
    expect(picked).toMatchObject({ ok: true, device: { device_id: "mac-ts" }, sameTailnet: true });
  });

  test("names an offline desktop when none are online", () => {
    const devices = [mk({ device_id: "mac-sleep", label: "Camerons-Mac-mini", last_seen: now - 600_000 })];
    const picked = pickPeerBrowserDevice(devices, now, { onlineWindowMs });
    expect(picked).toMatchObject({ ok: false, offlineMatch: "Camerons-Mac-mini" });
  });

  test("supports explicit selector by name or device id prefix and diagnoses failures", () => {
    const devices = [
      mk({ device_id: "7f1f14f400000001", label: "Camerons-Mac-mini" }),
      mk({ device_id: "9a2b3c4d00000002", label: "Camerons-MBP", browser_bridge_ready: false }),
    ];
    expect(pickPeerBrowserDevice(devices, now, { onlineWindowMs, selector: "7f1f14" })).toMatchObject({
      ok: true,
      device: { device_id: "7f1f14f400000001" },
    });
    expect(pickPeerBrowserDevice(devices, now, { onlineWindowMs, selector: "Camerons-MBP" })).toMatchObject({
      ok: false,
      reason: "Camerons-MBP's Chrome extension is not connected",
    });
  });
});
