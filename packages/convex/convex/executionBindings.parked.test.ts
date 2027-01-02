import { describe, expect, test } from "bun:test";
import { performSetDeviceReservation } from "./deviceReservation";
import { cancelFencedDeliveriesOnKill } from "./executionBindings";
import { CONVERSATION, USER, claimDelivery, initializeAndReady, tables } from "./executionBindings.testkit";
import { repairKeptMachine } from "./lib/recordsHold";
import { enqueuePendingMessage } from "./pendingMessages";
import { makeFakeDb } from "./testDb";

// A "continue" that recovery queued was parked while a reservation for the machine's records still held its sessions
// back. Nothing parks one now; the parked ones come back when the reservation ends (lib/recordsHold.ts).
describe("a parked recovery continue in a fenced conversation", () => {
  async function parked() {
    const db = makeFakeDb({ ...tables(), devices: [{ _id: "devices_1", user_id: USER, device_id: "device-1", label: "Host", is_remote: true, last_seen: 1, reserved_for: "records" }] });
    const ctx: any = { ...(await initializeAndReady(db)), scheduler: { async runAt() {}, async runAfter() {} } };
    const reserve = (purpose: string) => performSetDeviceReservation(ctx, USER, "device-1", purpose);
    const firstId = await enqueuePendingMessage(ctx, await db.get(CONVERSATION), USER, { content: "continue", client_id: "continue-blocked-1", recovery: true });
    await db.patch(firstId, { status: "held" });
    return { db, ctx, reserve, firstId };
  }

  test("no daemon can claim it, and it is first again when the reservation ends", async () => {
    const { db, ctx, reserve, firstId } = await parked();
    expect(await db.get(firstId)).toMatchObject({ status: "held", delivery_status: "pending" });
    expect(await claimDelivery(ctx)).toEqual({ state: "empty" });
    expect(db._tables.delivery_attempts).toHaveLength(0);
    await reserve("");
    expect((await claimDelivery(ctx, firstId)).permit.messageId).toBe(firstId);
  });

  test("a person's message takes its place and is the next one claimed", async () => {
    const { db, ctx, reserve, firstId } = await parked();
    const typed = await enqueuePendingMessage(ctx, await db.get(CONVERSATION), USER, { content: "please go on", client_id: "typed-1", human: true });
    expect(await db.get(firstId)).toMatchObject({ status: "cancelled", delivery_status: "cancelled-by-supersession" });
    expect((await claimDelivery(ctx, typed)).permit.messageId).toBe(typed);
  });

  test("a kill cancels it", async () => {
    const { db, ctx, reserve, firstId } = await parked();
    expect(await cancelFencedDeliveriesOnKill(ctx, CONVERSATION, 99)).toEqual({ cancelled: 1, inFlight: 0 });
    expect(await db.get(firstId)).toMatchObject({ status: "cancelled" });
  });

  test("is delivered by the repair while the reservation stands", async () => {
    const { db, ctx, firstId } = await parked();
    expect(await claimDelivery(ctx)).toEqual({ state: "empty" });
    await repairKeptMachine(ctx, (await db.get("devices_1")) as any);
    expect((await claimDelivery(ctx, firstId)).permit.messageId).toBe(firstId);
  });
});
