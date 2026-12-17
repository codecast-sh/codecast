import { describe, expect, test } from "bun:test";
import { splitLinks } from "./textLinks";

const hrefs = (text: string) => splitLinks(text).filter((p) => p.href).map((p) => p.href);

describe("splitLinks", () => {
  test("a bare host and a full address are links; the text around them stays", () => {
    expect(splitLinks("expo.dev > account ashotp > Settings > Access tokens")).toEqual([
      { text: "expo.dev", href: "https://expo.dev" },
      { text: " > account ashotp > Settings > Access tokens" },
    ]);
    expect(hrefs("Sign up at findymail.com (Starter, $99), then Profile > API")).toEqual(["https://findymail.com"]);
    expect(hrefs("open https://dash.cloudflare.com/518bafbd/home, then R2")).toEqual(["https://dash.cloudflare.com/518bafbd/home"]);
    expect(hrefs("Team browser sign-in: app.ramp.com and fly.io/dashboard.")).toEqual(["https://app.ramp.com", "https://fly.io/dashboard"]);
  });

  test("file names, versions and email addresses are not links", () => {
    expect(hrefs("edit secrets.ts and bump v1.2.3")).toEqual([]);
    expect(hrefs("mail ana@example.com about it")).toEqual([]);
    // A script is a file, not a stranger's site; a .sh host with a path or a scheme still links.
    expect(hrefs("run deploy.sh, then setup.sh")).toEqual([]);
    expect(hrefs("see codecast.sh/install or https://get.example.sh")).toEqual(["https://codecast.sh/install", "https://get.example.sh"]);
    expect(splitLinks("no links here")).toEqual([{ text: "no links here" }]);
  });
});
