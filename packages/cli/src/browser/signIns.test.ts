import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { siteHost } from "./signIns.js";
import { sharedSignIn } from "./subscribe.js";

test("the first finished sign-in card ends every wait for the same site that was already open", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sign-ins-")), "browser", "sign-ins.json");
  const at = (own: string, site: string, since: number, now = 100) => sharedSignIn(own, { site, since }, now, file);
  expect(at("waiting", "codecast.sh", 10)).toBe("waiting");
  expect(at("done", "codecast.sh", 20, 50)).toBe("done");
  expect(at("waiting", "codecast.sh", 10)).toBe("signed-in");
  // Another site's card, and one put up after that sign-in, still wait.
  expect(at("waiting", "example.com", 10)).toBe("waiting");
  expect(at("waiting", "codecast.sh", 60)).toBe("waiting");
  // A sign-in in another machine's Chrome is not this one's.
  expect(sharedSignIn("waiting", { site: "codecast.sh", since: 10, on: "host" }, 100, file)).toBe("waiting");
  // A card that ended by itself keeps its own word.
  expect(at("expired", "codecast.sh", 10)).toBe("expired");
});

test("a site is read however it is written", () => {
  expect(siteHost("https://www.codecast.sh/inbox?x=1")).toBe("codecast.sh");
  expect(siteHost("codecast.sh")).toBe("codecast.sh");
  expect(siteHost("not a site")).toBeNull();
});
