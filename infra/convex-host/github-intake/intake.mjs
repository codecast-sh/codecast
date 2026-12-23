// Takes GitHub App webhooks in before the Convex backend.
//
// GitHub waits 10 seconds for an answer and never sends a failed delivery
// again. The backend serves 128 requests at once, so when it is full a webhook
// waits in line until GitHub gives up. This service writes each delivery to
// disk, answers, and hands them to the backend in batches.
//
// It has two answers. 200 means the delivery is on disk and will reach the
// backend. Anything it does not take, it drops the connection on, and Caddy
// sends that request to the backend's own webhook route (route.caddy), the
// same as when this service is down. So it never answers GitHub with an error,
// and the backend stays the only judge of a signature this service rejects.
import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULTS = {
  // A batch: at most this many deliveries and, past the first, this many bytes.
  // The backend takes 16 MiB of arguments and 3 s of JavaScript per mutation.
  batchCount: 50,
  batchBytes: 2 * 1024 * 1024,
  // Bigger than this goes to the webhook route. GitHub sends up to 25 MB.
  maxBody: 4 * 1024 * 1024,
  // The disk is Postgres's too, so what is kept, failed/ included, is bounded (about 9 hours at 20 a second).
  maxSpoolBytes: 10 * 1024 ** 3,
  // Caddy gives this service 3 s; a disk slower than this is treated as broken.
  writeTimeoutMs: 2_000,
  sendTimeoutMs: 60_000,
  maxBackoffMs: 5_000,
  // How long a lane waits for company before it sends a batch that is not full.
  lingerMs: { ci: 1_000, main: 100 },
  retryFailedMs: 60 * 60_000,
  retryFailedForMs: 3 * 24 * 60 * 60_000,
};

// CI deliveries are 96% of the traffic, so they queue apart: after an outage a
// push or a pull request does not wait behind thousands of check runs. Each
// lane has one batch in flight, which keeps its order and caps the slots at two.
const laneOf = (event) => (/^(check_|workflow_|status$|deployment)/.test(event) ? "ci" : "main");

// Set-aside deliveries go in behind whatever came since, so only these kinds
// are tried again: a late check or synchronize would replace newer state. The
// rest stay in failed/. The same list as SAFE_LATE in githubMissedDeliveries.ts,
// but nobody watches this retry, so it holds back a close without a merge too:
// the pull request may have been reopened since. A merge is final.
export const SAFE_LATE = new Set([
  "push",
  "pull_request.opened",
  "pull_request.closed",
  "pull_request_review.submitted",
  "pull_request_review_comment.created",
  "issue_comment.created",
  "issues.opened",
]);
function safeLate({ event_type, body }) {
  if (SAFE_LATE.has(event_type)) return true;
  try {
    const { action, pull_request } = JSON.parse(body);
    const kind = `${event_type}.${action}`;
    return SAFE_LATE.has(kind) && (kind !== "pull_request.closed" || pull_request?.merged === true);
  } catch {
    return false;
  }
}

const FUNCTION = "githubIntake:storeDeliveries";
const DONE = new Set(["stored", "duplicate", "ignored"]);
// Answers that say "not now" rather than "not this".
const BUSY = new Set([408, 409, 425, 429]);

export async function createIntake({ dir, secret, backend, log = console.log, ...options }) {
  if (!secret) throw new Error("GITHUB_APP_WEBHOOK_SECRET is not set");
  const cfg = { ...DEFAULTS, ...options };
  const queueDir = path.join(dir, "queue");
  const failedDir = path.join(dir, "failed");
  await fs.mkdir(queueDir, { recursive: true });
  await fs.mkdir(failedDir, { recursive: true });
  const queueHandle = await fs.open(queueDir, "r");

  const stats = { accepted: 0, declined: 0, sent: 0, batches: 0, failed: 0 };
  let stopped = false;
  let spoolBytes = 0;
  let sequence = 0;

  // ── The disk ──
  // One file per delivery, named <lane>-<arrival ms>-<sequence>-<bytes>: the
  // name alone gives the order and the size. Its first line holds the headers.

  const lanes = { ci: newLane("ci"), main: newLane("main") };

  function newLane(name) {
    return { name, queue: [], limit: cfg.batchCount, tries: 0, stalled: false, wake: () => {}, interrupt: () => {} };
  }

  const bytesOf = (name) => Number(name.split("-")[3]) || 0;

  function enqueue(name) {
    const [lane] = name.split("-");
    lanes[lane].queue.push(name);
    lanes[lane].wake();
  }

  async function writeDelivery({ id, event, signature, body }) {
    const data = Buffer.from(JSON.stringify({ id, event, signature }) + "\n" + body);
    const name = [laneOf(event), String(Date.now()).padStart(14, "0"), String(sequence++).padStart(9, "0"), data.length].join("-");
    const file = path.join(queueDir, name);
    const handle = await fs.open(`${file}.tmp`, "wx");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } catch (error) {
      await fs.rm(`${file}.tmp`, { force: true }); // A full disk must not fill with halves.
      throw error;
    } finally {
      await handle.close();
    }
    await fs.rename(`${file}.tmp`, file);
    await queueHandle.sync();
    return name;
  }

  async function readDelivery(name, from = queueDir) {
    const text = await fs.readFile(path.join(from, name), "utf8");
    const end = text.indexOf("\n");
    const { id, event, signature } = JSON.parse(text.slice(0, end));
    return { delivery_id: id, event_type: event, signature, body: text.slice(end + 1) };
  }

  // A crash between the backend's commit and this delete sends the delivery
  // again; the backend drops it by its id.
  async function forget(name) {
    await fs.rm(path.join(queueDir, name), { force: true });
    spoolBytes -= bytesOf(name);
  }

  // Still on the disk, so still counted.
  async function setAside(name, why) {
    log(`set aside ${name}: ${why}`);
    stats.failed++;
    await fs.rename(path.join(queueDir, name), path.join(failedDir, name));
  }

  async function requeueFailed() {
    for (const name of (await fs.readdir(failedDir)).sort()) {
      if (Date.now() - Number(name.split("-")[1]) > cfg.retryFailedForMs) continue;
      const delivery = await readDelivery(name, failedDir).catch(() => null);
      if (!delivery || !safeLate(delivery)) continue;
      await fs.rename(path.join(failedDir, name), path.join(queueDir, name));
      enqueue(name);
    }
  }

  // ── Taking a delivery in ──

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > cfg.maxBody) return null;
      chunks.push(chunk);
    }
    // The text, as the backend will hash it: a body that is not UTF-8 fails the check here too.
    return Buffer.concat(chunks).toString("utf8");
  }

  function signatureMatches(body, signature) {
    const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(body).digest("hex"));
    const given = Buffer.from(signature);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** Why the delivery is not taken, or null once it is on disk. */
  async function take(req) {
    const id = req.headers["x-github-delivery"];
    const event = req.headers["x-github-event"];
    const signature = req.headers["x-hub-signature-256"];
    if (!id || !event || !signature) return "missing headers";
    if (event.startsWith("installation")) return "installation event";
    if (lanes[laneOf(event)].stalled) return "the backend refuses batches";
    if (spoolBytes > cfg.maxSpoolBytes) return "backlog full";
    const body = await readBody(req);
    if (body === null) return "too big";
    if (!signatureMatches(body, signature)) return "signature";
    let timer;
    const late = new Promise((done) => { timer = setTimeout(done, cfg.writeTimeoutMs, "disk too slow"); });
    // A write that lands after its deadline is still sent; the backend drops the second copy.
    const written = writeDelivery({ id, event, signature, body }).then((name) => { spoolBytes += bytesOf(name); enqueue(name); return null; });
    written.catch(() => {}); // The race below reports a failure; one after the deadline has nobody left to tell.
    return Promise.race([written, late]).finally(() => clearTimeout(timer));
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(status()));
    }
    let refusal;
    try {
      refusal = req.method === "POST" ? await take(req) : "not a POST";
    } catch (error) {
      refusal = String(error);
    }
    if (refusal) {
      stats.declined++;
      log(`declined ${req.headers["x-github-event"]} ${req.headers["x-github-delivery"]}: ${refusal}`);
      return res.destroy();
    }
    stats.accepted++;
    // switch.sh looks for its own ping here.
    if (req.headers["x-github-event"] === "ping") log(`ping ${req.headers["x-github-delivery"]} on disk`);
    res.setHeader("Content-Type", "application/json");
    res.end('{"success":true,"queued":true}');
  });
  // Longer than Caddy keeps an idle connection, so Caddy never writes to one closing under it.
  server.keepAliveTimeout = 150_000;

  // ── Handing deliveries on ──

  /** { outcomes } once stored, { refused } when the backend ran it and said no, { unavailable } otherwise. */
  async function send(lane, deliveries) {
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(new Error("no answer in time")), cfg.sendTimeoutMs);
    lane.interrupt = () => giveUp.abort();
    try {
      const response = await fetch(`${backend}/api/mutation`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: FUNCTION, args: { deliveries }, format: "json" }),
        signal: giveUp.signal,
      });
      const text = await response.text();
      let answer = null;
      try { answer = JSON.parse(text); } catch {}
      if (answer?.status === "success" && answer.value?.length === deliveries.length) return { outcomes: answer.value };
      const said = `${response.status} ${text.slice(0, 300)}`;
      if (answer?.status === "error") return { refused: said };
      if (response.status >= 400 && response.status < 500 && !BUSY.has(response.status)) return { refused: said };
      return { unavailable: said };
    } catch (error) {
      return { unavailable: String(error?.cause ?? error) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves after `ms`, or at a stop; with no `ms`, when a delivery arrives. */
  function wait(lane, ms) {
    return new Promise((done) => {
      const timer = ms === undefined ? undefined : setTimeout(done, ms);
      lane.interrupt = () => { clearTimeout(timer); done(); };
      if (ms === undefined) lane.wake = done;
    });
  }

  async function nextBatch(lane) {
    const names = [];
    const deliveries = [];
    let bytes = 0;
    while (names.length < lane.limit && names.length < lane.queue.length) {
      const name = lane.queue[names.length];
      bytes += Number(name.split("-")[3]);
      if (names.length && bytes > cfg.batchBytes) break;
      try {
        deliveries.push(await readDelivery(name));
        names.push(name);
      } catch (error) {
        lane.queue.splice(names.length, 1);
        await setAside(name, `unreadable: ${error}`).catch(() => {});
      }
    }
    return { names, deliveries };
  }

  // A refused batch is halved until the delivery at fault stands alone, and is
  // tried three times. Then an empty batch asks whose fault it is. If the
  // backend takes that, the delivery is set aside. If not, the backend refuses
  // everything (a deploy without the function, no secret): nothing is set
  // aside, new deliveries go to the webhook route, and the lane keeps trying.
  async function runLane(lane) {
    let backoff = 0;
    let lastError = "";
    const pause = async (why) => {
      if (why !== lastError) log(`${lane.name}: ${why}`);
      lastError = why;
      backoff = Math.min(backoff ? backoff * 2 : 250, cfg.maxBackoffMs);
      await wait(lane, backoff);
    };
    const settle = () => {
      lastError = "";
      backoff = 0;
      lane.tries = 0;
      lane.stalled = false;
    };
    while (!stopped) {
      if (!lane.queue.length) {
        await wait(lane);
        continue;
      }
      if (lane.queue.length < lane.limit) await wait(lane, cfg.lingerMs[lane.name]);
      const { names, deliveries } = await nextBatch(lane);
      if (stopped) return;
      if (!names.length) continue;
      const result = await send(lane, deliveries);
      // Stopped mid-send: the files stay, and the next run sends them again.
      if (stopped && !result.outcomes) return;
      if (result.unavailable) {
        // Smaller next time, in case the batch is what the backend cannot finish.
        lane.limit = Math.ceil(lane.limit / 2);
        await pause(`backend unavailable: ${result.unavailable}`);
        continue;
      }
      if (result.refused) {
        if (names.length > 1) {
          lane.limit = Math.ceil(names.length / 2);
          continue;
        }
        if (++lane.tries < 3) {
          await pause(`${names[0]} refused: ${result.refused}`);
          continue;
        }
        const empty = await send(lane, []);
        if (stopped) return;
        if (empty.outcomes) {
          lane.queue.shift();
          await setAside(names[0], `refused three times: ${result.refused}`);
          settle();
        } else {
          lane.stalled = Boolean(empty.refused);
          await pause(`backend refuses everything: ${empty.refused ?? empty.unavailable}`);
        }
        continue;
      }
      lane.queue.splice(0, names.length);
      for (const [i, name] of names.entries()) {
        if (DONE.has(result.outcomes[i])) await forget(name);
        else await setAside(name, result.outcomes[i]);
      }
      for (const [i, d] of deliveries.entries()) if (d.event_type === "ping") log(`ping ${d.delivery_id} sent: ${result.outcomes[i]}`);
      if (lastError) log(`${lane.name}: deliveries are going through again, ${lane.queue.length} waiting`);
      settle();
      lane.limit = Math.min(lane.limit * 2, cfg.batchCount);
      stats.batches++;
      stats.sent += names.length;
    }
  }

  function status() {
    const waiting = (lane) => ({
      waiting: lane.queue.length,
      oldest_s: lane.queue.length ? Math.round((Date.now() - Number(lane.queue[0].split("-")[1])) / 1000) : 0,
      stalled: lane.stalled,
    });
    return { ...stats, spool_bytes: spoolBytes, ci: waiting(lanes.ci), main: waiting(lanes.main) };
  }

  // ── Start: whatever the last run left comes first ──

  for (const name of (await fs.readdir(queueDir)).sort()) {
    // Never finished, so never answered.
    if (name.endsWith(".tmp")) await fs.rm(path.join(queueDir, name));
    else {
      spoolBytes += bytesOf(name);
      enqueue(name);
    }
  }
  for (const name of await fs.readdir(failedDir)) spoolBytes += bytesOf(name);
  // Then what was set aside: a restart is how a corrected secret arrives.
  await requeueFailed();
  // A lane that throws takes the process down: docker restarts it from the disk, and Caddy covers the gap.
  const running = [runLane(lanes.ci), runLane(lanes.main)];
  const retry = setInterval(() => requeueFailed().catch((error) => log(`retrying failed deliveries: ${error}`)), cfg.retryFailedMs);

  return {
    server,
    status,
    requeueFailed,
    async stop() {
      clearInterval(retry);
      await new Promise((closed) => { server.close(closed); server.closeIdleConnections(); });
      stopped = true;
      for (const lane of Object.values(lanes)) lane.interrupt();
      await Promise.all(running);
      await queueHandle.close();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
  const intake = await createIntake({
    dir: process.env.SPOOL_DIR ?? "/spool",
    secret: process.env.GITHUB_APP_WEBHOOK_SECRET,
    backend: process.env.BACKEND_URL ?? "http://backend:3210",
    log,
  });
  intake.server.listen(Number(process.env.PORT ?? 3220), process.env.HOST ?? "0.0.0.0", () => log(`listening on port ${intake.server.address().port}: ${JSON.stringify(intake.status())}`));
  setInterval(() => log(JSON.stringify(intake.status())), 60_000).unref();
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => intake.stop().then(() => process.exit(0)));
}
