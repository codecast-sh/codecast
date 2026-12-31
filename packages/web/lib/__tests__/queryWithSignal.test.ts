import { test } from "bun:test";
import { runHibernationChild } from "../../hooks/__tests__/fixtures/runHibernationChild";
import { expectChildTestsPassed } from "../../test-helpers/childTests";

test("recovery cancellation removes real Convex subscriptions in isolation", async () => {
  const child = await runHibernationChild([
    "test", `${import.meta.dir}/fixtures/queryWithSignal.ts`,
  ], 10_000);
  expectChildTestsPassed(child, 2);
}, 12_000);
