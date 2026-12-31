// Invented source files, as GitHub sends a changed file: what the Code section of each sample draws.
import type { CodeFile } from "../../lib/changes/page";

const file = (filename: string, patch: string, status = "modified"): CodeFile => {
  const lines = patch.split("\n");
  const count = (mark: string) => lines.filter((l) => l.startsWith(mark)).length;
  return { filename, status, additions: count("+"), deletions: count("-"), changes: count("+") + count("-"), patch };
};

const BILLING = [
  file("src/webhooks/retry.ts", `@@ -12,9 +12,16 @@ import { queue } from "./queue";
 
 export async function attempt(event: WebhookEvent, n: number) {
   const status = await deliver(event).catch(() => 504);
-  if (status < 300) return queue.done(event);
-  return queue.fail(event, status);
+  if (status < 300) return queue.done(event, n);
+  if (!retryable(status) || n >= MAX_ATTEMPTS) {
+    return queue.deadLetter(event, { status, attempts: n });
+  }
+  return queue.later(event, n + 1, backoff(n));
 }
 
+/** 2, 4, 8, then 16 seconds, each with up to 20% added so retries spread out. */
+export const backoff = (n: number) => 1000 * 2 ** n * (1 + Math.random() * 0.2);
+
 export function receive(event: WebhookEvent) {
   return attempt(event, 1);
 }`),
  file("src/webhooks/retry.test.ts", `@@ -0,0 +1,14 @@
+import { expect, test } from "bun:test";
+import { attempt } from "./retry";
+import { failing, queue } from "./testing";
+
+test("a fifth failure goes to the dead letter queue", async () => {
+  await attempt(failing(503), 5);
+  expect(queue.dead).toHaveLength(1);
+  expect(queue.dead[0].attempts).toBe(5);
+});
+
+test("a 410 is never tried again", async () => {
+  await attempt(failing(410), 1);
+  expect(queue.scheduled).toHaveLength(0);
+});`, "added"),
  file("src/webhooks/queue.ts", `@@ -31,6 +31,10 @@ export const queue = {
     return db.insert("deliveries", { event_id: event.id, status: "done" });
   },
 
+  async later(event: WebhookEvent, attempt: number, wait: number) {
+    return db.insert("deliveries", { event_id: event.id, attempt, due_at: Date.now() + wait });
+  },
+
   async attempts(event: WebhookEvent) {
     return db.query("deliveries").where("event_id", event.id).order("at");
   },`),
  file("docs/webhooks.md", `@@ -8,4 +8,7 @@ Each event is sent to every endpoint that asked for it.
 ## When an endpoint fails
 
-We log the failure. Send the event again from the dashboard.
+We try again after 2, 4, 8 and 16 seconds. After the fifth try the event waits in
+the dead letter queue, where you can send it again.
+
+An endpoint that answers 410 is not tried again.`),
];
const WEB = [
  file("components/invoices/InvoiceList.tsx", `@@ -24,12 +24,17 @@ export function InvoiceList({ account }: { account: Account }) {
   const [search, setSearch] = useSearch();
-  const [range, setRange] = useState<Range | null>(null);
+  const [range, setRange] = useSearchParam("dates", parseRange);
   const invoices = useInvoices(account.id, { search, range });
 
   return (
     <section>
-      <Filters search={search} onSearch={setSearch} />
+      <header className="flex items-center gap-2">
+        <Filters search={search} onSearch={setSearch} range={range} onRange={setRange} />
+        <ExportButton filters={{ search, range }} />
+      </header>
       {invoices.map((i) => (
-        <InvoiceRow key={i.id} invoice={i} />
+        <InvoiceRow key={i.id} invoice={i} pinned={account.pinned.includes(i.customer_id)} />
       ))}
     </section>
   );`),
  file("components/invoices/InvoiceRow.tsx", `@@ -9,7 +9,8 @@ export function InvoiceRow({ invoice }: Props) {
   return (
     <Link href={\`/invoices/\${invoice.number}\`} className="row">
       <span className="tabular-nums">{invoice.number}</span>
-      <span>{format(invoice.issued_at, "d MMMM")}</span>
+      <span>{format(invoice.issued_at, "d MMM")}</span>
+      {pinned ? <Pin aria-label="Pinned" /> : null}
       <Money cents={invoice.total} />
     </Link>
   );`),
  file("lib/dates.test.ts", `@@ -14,3 +14,8 @@ test("a range survives the address", () => {
   expect(parseRange("2026-11-01..2026-11-14")).toEqual({ from: nov(1), to: nov(14) });
 });
+
+test("a range with its ends swapped is read the right way round", () => {
+  expect(parseRange("2026-11-14..2026-11-01")).toEqual({ from: nov(1), to: nov(14) });
+});`),
];
const GATEWAY = [
  file("limits/bucket.go", `@@ -18,8 +18,17 @@ type Bucket struct {
 	refilled time.Time
 }
 
-func (b *Bucket) Take() bool {
-	return true
+// Take spends one token and says how long to wait when there is none.
+func (b *Bucket) Take(now time.Time) (ok bool, wait time.Duration) {
+	b.refill(now)
+	if b.tokens < 1 {
+		return false, time.Duration(float64(time.Second) / b.rate)
+	}
+	b.tokens--
+	return true, 0
 }`),
  file("limits/middleware.go", `@@ -7,6 +7,12 @@ func Limit(next http.Handler, buckets *Buckets) http.Handler {
 	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
 		key := auth.Key(r)
+		if ok, wait := buckets.For(key).Take(time.Now()); !ok {
+			w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())+1))
+			http.Error(w, "too many requests for key "+key.Name, http.StatusTooManyRequests)
+			return
+		}
 		next.ServeHTTP(w, r)
 	})
 }`),
];

/** A sample's files: between one and four of its repository's. */
export function filesFor(repo: string, i: number): CodeFile[] {
  const all = repo === "acme/web" ? WEB : repo === "acme/billing" ? BILLING : GATEWAY;
  return all.slice(0, 1 + (i % all.length) || 1);
}
export const ALL_WEB_FILES = WEB;
