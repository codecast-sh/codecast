// `cast decide --design`: what it reads, what it refuses before uploading, and the card it posts.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { attachDesigns, parseDesignArg, type ShotUpload } from "./decideDesign";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decide-design-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
/** A PNG's header, as far as its size: enough for the upload and the card's layout. */
const png = (width: number, height: number) => {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
};
const file = (name: string, data: string | Buffer) => { const f = path.join(dir, name); fs.writeFileSync(f, data); return f; };
const [A, B, NOW] = [file("a.png", png(390, 844)), file("b.png", png(1280, 800)), file("now.png", png(390, 844))];
const PROTO = file("proto.html", "<!doctype html><title>Proto</title><p>try me</p>");
const CLOSED = `https://codecast.sh/i/${"c".repeat(32)}`;

describe("--design", () => {
  it("reads an option or today, a file or address, and a label", () => {
    expect(parseDesignArg("1=new.png")).toEqual({ option: 0, ref: "new.png" });
    expect(parseDesignArg("2 = https://x.test/a=b.png :: On a phone")).toEqual({ option: 1, ref: "https://x.test/a=b.png", label: "On a phone" });
    expect(parseDesignArg("today=now.png")).toEqual({ option: "today", ref: "now.png" });
    expect(() => parseDesignArg("new.png")).toThrow(/--design expects/);
  });

  const uploads: string[] = [];
  const upload: ShotUpload = async (ref) => { uploads.push(ref); return { src: `up:${path.basename(ref)}` }; };
  const publish = async (f: string) => ({ slug: `slug-${path.basename(f, ".html")}`, url: "https://x.test/a/slug" });
  beforeEach(() => { uploads.length = 0; });

  it("pictures go on in the order given, a page becomes the prototype, and today's stay apart", async () => {
    const options = [{ label: "Photo" }, { label: "Card" }, { label: "None" }];
    const { today_shots } = await attachDesigns(options, [`1=${A}`, `1=${B} :: Wide`, `1=${PROTO}`, `2=${PROTO}`, `today=${NOW}`], undefined, upload, publish);
    expect(options as unknown).toEqual([
      { label: "Photo", page_slug: "slug-proto", shots: [{ src: "up:a.png", alt: "Photo: a" }, { src: "up:b.png", alt: "Photo: Wide", label: "Wide" }] },
      { label: "Card", page_slug: "slug-proto", shots: [] },
      { label: "None" },
    ]);
    expect(today_shots).toEqual([{ src: "up:now.png", alt: "Today: now" }]);
  });

  it("new pictures replace an option's old ones; a page alone keeps them; today=none takes that one off", async () => {
    const was = { src: CLOSED, alt: "Old", width: 10, height: 20 };
    const options = [{ label: "Photo", shots: [was] }, { label: "Card", shots: [was] }];
    const { today_shots } = await attachDesigns(options, [`1=${A}`, `2=${PROTO}`, "today=none"], [was], upload, publish);
    expect(options[0].shots as unknown).toEqual([{ src: "up:a.png", alt: "Photo: a" }]);
    expect(options[1].shots as unknown).toEqual([{ ...was, src: "up:" + "c".repeat(32) }]);
    expect(today_shots).toEqual([]);
  });

  it("refuses a missing file, a missing option, a page as today's screen and a seventh picture, before any upload", async () => {
    const options = () => [{ label: "Photo" }];
    await expect(attachDesigns(options(), [`1=${A}`, "1=gone.png"], undefined, upload, publish)).rejects.toThrow("no such file or page");
    await expect(attachDesigns(options(), [`2=${A}`], undefined, upload, publish)).rejects.toThrow("no option 2");
    await expect(attachDesigns(options(), [`1=${A}`, `today=${PROTO}`], undefined, upload, publish)).rejects.toThrow("takes a picture");
    await expect(attachDesigns(options(), Array(7).fill(`1=${A}`), undefined, upload, publish)).rejects.toThrow("at most 6");
    expect(uploads).toEqual([]);
  });
});

describe("a design card on the wire", () => {
  const SITE = "https://x.test";
  const calls: Array<{ path: string; body: any }> = [];
  const real = { fetch: globalThis.fetch, log: console.log, error: console.error, exit: process.exit };
  let logs: string[] = [];
  const deps = { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any;
  const shown = { id: "d1", short_id: "sd-7", status: "pending", options: [{ label: "Photo", shots: [{ src: CLOSED, alt: "Old" }] }, { label: "Card", page_slug: "pagecard", page_url: `${SITE}/a/pagecard` }] };

  beforeEach(() => {
    calls.length = 0;
    logs = [];
    let n = 0;
    globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
      const at = String(url).slice(SITE.length);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ path: at, body });
      const reply = at === "/cli/closed-pictures/upload" ? { url: `https://codecast.sh/i/${String(++n).repeat(32)}` }
        : at === "/cli/decide/show" ? { decision: shown }
        : { id: "d1", short_id: "sd-7" };
      return new Response(JSON.stringify(reply), { status: 200 });
    }) as typeof fetch;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as any;
  });
  afterEach(() => { globalThis.fetch = real.fetch; console.log = real.log; console.error = real.error; process.exit = real.exit; });

  async function run(...argv: string[]) {
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, deps);
    await program.parseAsync(["node", "cast", "decide", ...argv]);
  }
  const sent = () => calls.find((c) => c.path === "/cli/decide")!.body;

  it("needs no context and no page, starts no readers, and sends closed pictures with their sizes", async () => {
    await run("Which page?", "-o", "Photo", "-o", "Card", "--design", `1=${A}`, "--design", `2=${B} :: Wide`, "--design", `today=${NOW}`, "--no-task");
    const body = sent();
    expect(body.options).toEqual([
      { label: "Photo", shots: [{ src: `https://codecast.sh/i/${"1".repeat(32)}`, width: 390, height: 844, alt: "Photo: a" }] },
      { label: "Card", shots: [{ src: `https://codecast.sh/i/${"2".repeat(32)}`, width: 1280, height: 800, alt: "Card: Wide", label: "Wide" }] },
    ]);
    expect(body.today_shots).toHaveLength(1);
    expect([body.check, body.report_slug, body.context_md]).toEqual([undefined, undefined, undefined]);
    expect(logs.join("\n")).not.toContain("no page");
  });

  it("an edit that names only a design starts from the card's options as they stand", async () => {
    await run("edit", "sd-7", "--design", `2=${B}`);
    const body = sent();
    expect(body).toMatchObject({ action: "edit", decision_id: "sd-7" });
    expect(body.options).toEqual([
      { label: "Photo", shots: [{ src: CLOSED, alt: "Old" }] },
      { label: "Card", page_slug: "pagecard", shots: [{ src: `https://codecast.sh/i/${"1".repeat(32)}`, width: 1280, height: 800, alt: "Card: b" }] },
    ]);
    expect(body.today_shots).toBeUndefined();
  });

  it("a card with no design still needs its reasoning", async () => {
    await expect(run("Which page?", "-o", "Photo", "-o", "Card", "--no-task")).rejects.toThrow("exit 1");
    expect(calls).toEqual([]);
  });

  it("show says where each picture and prototype is", async () => {
    await run("show", "sd-7");
    expect(logs.join("\n")).toContain(`picture: Old ${CLOSED}`);
  });
});
