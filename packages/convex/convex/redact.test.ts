import { describe, expect, test } from "bun:test";
import { redactSecrets } from "./redact";

describe("redactSecrets", () => {
  test("a client marker survives verbatim while a raw secret beside it is still replaced", () => {
    const toolOutput = [
      "PLAIN_SETTING=[redacted:known:PLAIN_SETTING]",
      "APP_PASSWORD=[redacted:known:APP_PASSWORD]",
      "DB_SECRET=[redacted:secret-assignment]",
      "SESSION_TOKEN=q8Z2mW9xL4vT7nB1raw",
    ].join("\n");
    const out = redactSecrets(toolOutput);
    expect(out).toContain("APP_PASSWORD=[redacted:known:APP_PASSWORD]");
    expect(out).toContain("DB_SECRET=[redacted:secret-assignment]");
    expect(out).not.toContain("q8Z2mW9xL4vT7nB1raw");
    expect(out).toContain("[REDACTED_API_KEY]");
  });

  test("idempotent over its own output", () => {
    const once = redactSecrets("MY_API_TOKEN: abcdef1234567890");
    expect(once).not.toContain("abcdef1234567890");
    expect(redactSecrets(once)).toBe(once);
  });
  test("a credential-named key whose right hand side is code keeps the line", () => {
    const code = [
      "  const { GITHUB_TOKEN: _production, GH_TOKEN: _set, ...env } = process.env;",
      "  const opts = { API_KEY: process.env.API_KEY, retries: 3 };",
      "  call({ SESSION_TOKEN: config?.sessionToken });",
    ];
    for (const line of code) expect(redactSecrets(line)).toBe(line);
  });

  test("a literal value under a credential name is still replaced", () => {
    for (const line of [
      "GITHUB_TOKEN=abcdefghijk",
      "DB_PASSWORD: correcthorsebattery",
      "{ API_TOKEN: 'abcdefghijkl', x: 1 }",
      "SESSION_TOKEN=q8Z2mW9xL4vT7nB1raw, user=bob",
      "AUTH_SECRET: a1b2c3d4e5f6;",
      "export DB_PASSWORD=correcthorsebattery; npm start",
      "mysql_password=hunterhunter,",
      "fn(API_TOKEN=abcdefghijklmnop)",
      "AUTH_TOKEN: abcdefghijklmnopQRSTUVWXyz}",
      "DB_PASSWORD=correct.horse.battery;",
      "SESSION_TOKEN=_underscoredsecret,",
    ]) expect(redactSecrets(line)).toContain("[REDACTED_API_KEY]");
  });
});
