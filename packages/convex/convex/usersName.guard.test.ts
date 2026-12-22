import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// A name a person chose is never deleted or refused (lib/personNaming `nameIsOwnAddress` decides at read time). So no
// module clears a name to hide it, and the profile save refuses nothing about the name.
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "_generated" || name === "node_modules") continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) sources(abs, out);
    else if (/\.ts$/.test(name) && !/\.(test|testing|testkit)\./.test(name)) out.push(abs);
  }
  return out;
}
const files = sources(import.meta.dir).map((abs) => ({ rel: abs.slice(import.meta.dir.length + 1), src: readFileSync(abs, "utf8") }));

test("no module clears a name to keep it from reading as an address", () => {
  expect(files.filter((f) => /clearAddressName/.test(f.src)).map((f) => f.rel)).toEqual([]);
});

test("the profile save takes the name it is given", () => {
  const users = files.find((f) => f.rel === "users.ts")!.src;
  const start = users.indexOf("export const updateProfile");
  const save = users.slice(start, users.indexOf("await ctx.db.patch(userId, updateData);", start));
  expect(save).not.toMatch(/nameIsOwnAddress|hide_email|While your email/);
});
