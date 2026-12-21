import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mintAppToken } from "./githubApp";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

describe("a CI job's GitHub App token", () => {
  test("asks GitHub for only the scope it is given", async () => {
    let body: any = null;
    const fetchImpl = (async (_url: string, init: any) => { body = JSON.parse(init.body); return new Response(JSON.stringify({ token: "t" })); }) as any;
    expect(await mintAppToken({ id: 1, installation: 2 }, pem, { repositories: ["codecast"], permissions: { contents: "read" } }, fetchImpl)).toBe("t");
    expect(body).toEqual({ repositories: ["codecast"], permissions: { contents: "read" } });
  });
});
