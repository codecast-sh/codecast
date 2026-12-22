// Prints `GITHUB_APP_WEBHOOK_SECRET=<value>` for .env, read from the backend's
// own environment. Runs inside the logtail container, which holds the admin
// key and lacks the package.json `convex env get` wants. Prints nothing and
// fails unless the value is 64 plain characters. The README has the command.
const { CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key } = process.env;
const name = "GITHUB_APP_WEBHOOK_SECRET";
const response = await fetch(`${url}/api/query`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Convex ${key}` },
  body: JSON.stringify({ path: "_system/cli/queryEnvironmentVariables:get", args: { name }, format: "json" }),
});
const { value: row } = await response.json();
const value = typeof row === "string" ? row : row?.value;
if (!/^[\w-]{64}$/.test(value ?? "")) {
  console.error(`not usable: status ${response.status}, ${value?.length ?? 0} characters`);
  process.exit(1);
}
process.stdout.write(`${name}=${value}\n`);
