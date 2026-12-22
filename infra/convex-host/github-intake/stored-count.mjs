// Prints how many deliveries the backend stored between two times (epoch ms):
// `node --input-type=module - <from> <to>`, inside the logtail container,
// which holds the admin key. switch.sh compares before with after.
const { CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key } = process.env;
const [from, to] = process.argv.slice(-2).map(Number);
const response = await fetch(`${url}/api/query`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Convex ${key}` },
  body: JSON.stringify({ path: "githubIntake:storedBetween", args: { from, to }, format: "json" }),
  signal: AbortSignal.timeout(30_000),
});
const answer = await response.json();
if (!Number.isInteger(answer.value)) throw new Error(`no count: ${response.status} ${JSON.stringify(answer).slice(0, 200)}`);
console.log(answer.value);
