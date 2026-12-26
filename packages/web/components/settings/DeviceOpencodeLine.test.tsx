import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DeviceOpencodeLine } from "./DeviceOpencodeLine";
import type { Device } from "../DeviceBadge";

const row = (over: Partial<Device> = {}) => ({ online: true, ...over }) as Device;
const show = (d: Device) => renderToStaticMarkup(<DeviceOpencodeLine d={d} />);

describe("DeviceOpencodeLine", () => {
  test("a machine whose OpenCode store cannot be read says so, and to update when there is something to update to", () => {
    expect(show(row({ opencode_store_unreadable: true, update_available: "1.2.3" }))).toContain("Can&#x27;t read this OpenCode version, update codecast");
  });

  test("on the newest codecast it does not send the person to an update that is not there", () => {
    const html = show(row({ opencode_store_unreadable: true }));
    expect(html).toContain("Can&#x27;t read this OpenCode version yet");
    expect(html).not.toContain("update codecast");
  });

  test("the line wraps, so the action at its end stays readable at phone width (390 px)", () => {
    // A truncated line is cut at the row edge, and the words it cuts are "update codecast". Nothing here may clip or
    // keep the text on one line, and a long word must break rather than push the row wider than the screen.
    const html = show(row({ opencode_store_unreadable: true, update_available: "1.2.3" }));
    const classes = html.match(/class="([^"]*)"/)![1].split(" ");
    expect(classes).toContain("break-words");
    for (const clipping of ["truncate", "whitespace-nowrap", "overflow-hidden", "text-ellipsis"]) expect(classes).not.toContain(clipping);
  });

  test("a row from an older daemon, or one that can read its store, shows nothing", () => {
    expect(show(row())).toBe("");
    expect(show(row({ opencode_store_unreadable: false }))).toBe("");
  });

  test("a machine that is not beating shows nothing, whatever its daemon wrote before it went quiet", () => {
    expect(show(row({ online: false, opencode_store_unreadable: true }))).toBe("");
  });
});
