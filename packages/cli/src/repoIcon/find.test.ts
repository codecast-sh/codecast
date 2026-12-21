import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dibEntry, icoFile, rgbaPng } from "../test-helpers/pngFixtures.js";
import { spawnSync } from "../proc.js";
import { findRepoIcon, openedFileIsAt, readInside } from "./find.js";
import { decodePng } from "./png.js";

let dir: string;
let root: string;
let outside: string;
const solid = (r: number, g: number, b: number, size = 80): Uint8Array => rgbaPng(size, size, () => [r, g, b, 255]);
const put = (rel: string, bytes: Uint8Array | string): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), bytes);
};
const colorOf = async (): Promise<number[] | null> => {
  const found = await findRepoIcon(root);
  const image = found && decodePng(found.png);
  return image ? Array.from(image.data.subarray(0, 3)) : null;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-icon-find-"));
  root = path.join(dir, "repo");
  outside = path.join(dir, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("findRepoIcon candidates", () => {
  test("a repo with no match gives null", async () => {
    put("README.md", "hello");
    expect(await findRepoIcon(root)).toBeNull();
  });
  test("each listed path is found", async () => {
    for (const [rel, bytes] of [
      ["favicon.png", solid(1, 2, 3)],
      ["favicon.ico", icoFile([{ png: solid(1, 2, 3, 32), width: 32, height: 32 }])],
      ["public/favicon.png", solid(1, 2, 3)],
      ["public/favicon.ico", icoFile([{ dib: dibEntry(16, 16, 32, () => [1, 2, 3, 255]), width: 16, height: 16, bits: 32 }])],
      ["app/icon.png", solid(1, 2, 3)],
      ["app/icon.ico", icoFile([{ png: solid(1, 2, 3, 32), width: 32, height: 32 }])],
      ["logo.png", solid(1, 2, 3)],
      ["assets/logo.png", solid(1, 2, 3)],
      ["docs/logo.png", solid(1, 2, 3)],
      [".github/logo.png", solid(1, 2, 3)],
    ] as const) {
      fs.rmSync(root, { recursive: true, force: true });
      fs.mkdirSync(root);
      put(rel, bytes);
      expect({ rel, found: (await findRepoIcon(root))?.source }).toEqual({ rel, found: rel });
      expect(await colorOf()).toEqual([1, 2, 3]);
    }
  });
  test("an AppIcon.appiconset gives its largest png", async () => {
    put("ios/App/Assets.xcassets/AppIcon.appiconset/Contents.json", "{}");
    put("ios/App/Assets.xcassets/AppIcon.appiconset/small.png", solid(1, 1, 1, 20));
    put("ios/App/Assets.xcassets/AppIcon.appiconset/big.png", rgbaPng(300, 300, (x, y) => [(x * 7) % 256, (y * 3) % 256, 9, 255]));
    expect((await findRepoIcon(root))?.source).toBe("ios/App/Assets.xcassets/AppIcon.appiconset/big.png");
  });
  test("an Android ic_launcher gives the densest mipmap", async () => {
    put("android/app/src/main/res/mipmap-mdpi/ic_launcher.png", solid(1, 1, 1, 48));
    put("android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png", solid(2, 2, 2, 192));
    put("android/app/src/main/res/mipmap-hdpi/ic_launcher.png", solid(3, 3, 3, 72));
    expect((await findRepoIcon(root))?.source).toBe("android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png");
  });
  test("package.json icon wins, then app icons, logo and favicon in that order", async () => {
    put("favicon.png", solid(5, 5, 5));
    expect(await colorOf()).toEqual([5, 5, 5]);
    put("logo.png", solid(4, 4, 4));
    expect(await colorOf()).toEqual([4, 4, 4]);
    put("android/app/src/main/res/mipmap-hdpi/ic_launcher.png", solid(3, 3, 3));
    expect(await colorOf()).toEqual([3, 3, 3]);
    put("app/icon.png", solid(2, 2, 2));
    expect(await colorOf()).toEqual([2, 2, 2]);
    put("brand/mark.png", solid(1, 1, 1));
    put("package.json", JSON.stringify({ name: "x", icon: "brand/mark.png" }));
    expect(await colorOf()).toEqual([1, 1, 1]);
  });
  test("an SVG favicon or logo is never read, and the next raster candidate is used", async () => {
    put("favicon.ico", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    put("logo.svg", "<svg/>");
    put("app/icon.png", "<svg/>");
    expect(await findRepoIcon(root)).toBeNull();
    put("public/favicon.png", solid(7, 7, 7));
    expect(await colorOf()).toEqual([7, 7, 7]);
  });
  test("a corrupt or oversized candidate falls through to the next", async () => {
    put("logo.png", solid(1, 1, 1).subarray(0, 30));
    put("favicon.png", solid(8, 8, 8));
    expect(await colorOf()).toEqual([8, 8, 8]);
    put("logo.png", new Uint8Array(3 * 1024 * 1024));
    expect(await colorOf()).toEqual([8, 8, 8]);
  });
  test("package.json icon that is a URL, absolute, or climbs out is ignored", async () => {
    fs.writeFileSync(path.join(outside, "secret.png"), solid(9, 9, 9));
    for (const icon of ["https://example.com/a.png", path.join(outside, "secret.png"), "../outside/secret.png", "a/../../outside/secret.png", "file:///etc/passwd", ""]) {
      put("package.json", JSON.stringify({ icon }));
      expect({ icon, found: await findRepoIcon(root) }).toEqual({ icon, found: null });
    }
  });
});

describe("path safety", () => {
  test("a symlinked file is skipped, whether it points outside or inside", async () => {
    fs.writeFileSync(path.join(outside, "secret.png"), solid(9, 9, 9));
    fs.symlinkSync(path.join(outside, "secret.png"), path.join(root, "favicon.png"));
    put("real.png", solid(6, 6, 6));
    fs.symlinkSync(path.join(root, "real.png"), path.join(root, "logo.png"));
    expect(await findRepoIcon(root)).toBeNull();
    expect(await readInside(root, "favicon.png")).toBeNull();
  });
  test("a symlinked folder on the way is skipped", async () => {
    fs.writeFileSync(path.join(outside, "favicon.png"), solid(9, 9, 9));
    fs.symlinkSync(outside, path.join(root, "public"));
    fs.symlinkSync(outside, path.join(root, "assets"));
    expect(await findRepoIcon(root)).toBeNull();
  });
  test("a symlinked appiconset or mipmap folder is skipped", async () => {
    fs.mkdirSync(path.join(outside, "set"));
    fs.writeFileSync(path.join(outside, "set", "a.png"), solid(9, 9, 9));
    fs.mkdirSync(path.join(root, "ios"));
    fs.symlinkSync(path.join(outside, "set"), path.join(root, "ios", "AppIcon.appiconset"));
    expect(await findRepoIcon(root)).toBeNull();
  });
  test("a .. segment or an absolute path never leaves the checkout", async () => {
    fs.writeFileSync(path.join(outside, "secret.png"), solid(9, 9, 9));
    expect(await readInside(root, "../outside/secret.png")).toBeNull();
    expect(await readInside(root, "x/../../outside/secret.png")).toBeNull();
    expect(await readInside(root, path.join(outside, "secret.png"))).toBeNull();
  });
  test("a checkout reached through a symlinked path still reads its own files", async () => {
    put("favicon.png", solid(3, 4, 5));
    const alias = path.join(dir, "alias");
    fs.symlinkSync(root, alias);
    expect((await findRepoIcon(alias))?.source).toBe("favicon.png");
  });
  test("a folder is not a file", async () => {
    fs.mkdirSync(path.join(root, "favicon.png"));
    expect(await readInside(root, "favicon.png")).toBeNull();
  });
  // A FIFO opened for reading waits for a writer, so a reporter that opened one would hang for good.
  const fifoTest = process.platform === "win32" ? test.skip : test;
  const WAIT_MS = 1500;
  const settles = async <T>(work: Promise<T>): Promise<{ done: true; value: T } | { done: false }> =>
    Promise.race([work.then((value) => ({ done: true as const, value })), new Promise<{ done: false }>((r) => setTimeout(() => r({ done: false }), WAIT_MS))]);
  // Opening the pipe from our side lets a reader that did block go on, so a failing run ends instead of leaking a stuck thread.
  const release = (fifo: string): void => { try { fs.closeSync(fs.openSync(fifo, fs.constants.O_RDWR)); } catch { /* nothing was waiting */ } };
  fifoTest("a FIFO where an icon should be is skipped without waiting for a writer", async () => {
    const fifo = path.join(root, "favicon.png");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    put("logo.png", solid(4, 5, 6));
    const read = await settles(readInside(root, "favicon.png"));
    release(fifo);
    expect(read).toEqual({ done: true, value: null });
    const found = await settles(findRepoIcon(root));
    release(fifo);
    expect(found.done).toBe(true);
    expect(found.done && found.value?.source).toBe("logo.png");
  });
  fifoTest("a file swapped for a FIFO right before the open is not waited on", async () => {
    put("favicon.png", solid(1, 2, 3));
    const file = path.join(root, "favicon.png");
    const realOpen = fs.promises.open;
    (fs.promises as any).open = async (...args: Parameters<typeof realOpen>) => {
      fs.rmSync(file);
      spawnSync("mkfifo", [file]);
      return realOpen(...args);
    };
    try {
      const read = await settles(readInside(root, "favicon.png"));
      release(file);
      expect(read).toEqual({ done: true, value: null });
    } finally {
      fs.promises.open = realOpen;
    }
  });
  test("a folder swapped for a link between the checks and the open is not read", async () => {
    put("public/favicon.png", solid(1, 2, 3));
    fs.writeFileSync(path.join(outside, "favicon.png"), solid(9, 9, 9));
    const folder = path.join(root, "public");
    const parked = path.join(root, "public.parked");
    const realOpen = fs.promises.open;
    const swapDuring = (swapBack: boolean) => {
      (fs.promises as any).open = async (...args: Parameters<typeof realOpen>) => {
        fs.renameSync(folder, parked);
        fs.symlinkSync(outside, folder);
        try {
          return await realOpen(...args);
        } finally {
          if (swapBack) {
            fs.unlinkSync(folder);
            fs.renameSync(parked, folder);
          }
        }
      };
    };
    try {
      // The link stays: the open follows it, and the path no longer resolves to itself.
      swapDuring(false);
      expect(await readInside(root, "public/favicon.png")).toBeNull();
      fs.unlinkSync(folder);
      fs.renameSync(parked, folder);
      // The link is put back right after the open: the path is clean again, but names another file than the handle holds.
      swapDuring(true);
      expect(await readInside(root, "public/favicon.png")).toBeNull();
    } finally {
      fs.promises.open = realOpen;
    }
    expect(await readInside(root, "public/favicon.png")).not.toBeNull();
  });
});

describe("openedFileIsAt", () => {
  const withHandle = async (file: string, fn: (h: fs.promises.FileHandle) => Promise<void>): Promise<void> => {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY);
    try { await fn(handle); } finally { await handle.close(); }
  };
  test("is true for the file the handle holds, and false for another file or a path through a link", async () => {
    put("a/icon.png", solid(1, 1, 1));
    put("b/icon.png", solid(2, 2, 2));
    fs.writeFileSync(path.join(outside, "icon.png"), solid(3, 3, 3));
    fs.symlinkSync(outside, path.join(root, "link"));
    const real = fs.realpathSync(root);
    const at = (rel: string): string => path.join(real, rel);
    await withHandle(at("a/icon.png"), async (h) => {
      expect(await openedFileIsAt(h, at("a/icon.png"))).toBe(true);
      expect(await openedFileIsAt(h, at("b/icon.png"))).toBe(false);
      expect(await openedFileIsAt(h, at("missing.png"))).toBe(false);
    });
    // Opened through the linked middle folder: the handle and the path agree on the file, but the path is not its own real path.
    await withHandle(at("link/icon.png"), async (h) => {
      expect(await openedFileIsAt(h, at("link/icon.png"))).toBe(false);
    });
  });
  test("is false for a folder", async () => {
    fs.mkdirSync(path.join(root, "dir"));
    await withHandle(path.join(fs.realpathSync(root), "dir"), async (h) => {
      expect(await openedFileIsAt(h, path.join(fs.realpathSync(root), "dir"))).toBe(false);
    });
  });
});
