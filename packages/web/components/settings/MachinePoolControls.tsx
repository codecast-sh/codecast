"use client";

import { samePool, type MachinePool, type RoutingPool } from "@codecast/shared/contracts";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { deviceDisplayName, useDevices, type Device } from "../DeviceBadge";
import { Button } from "../ui/button";

const FIELD = "h-7 max-w-full rounded-md border border-sol-border bg-sol-bg-alt px-2 text-meta text-sol-text";

/**
 * The team a pool takes sessions for. Choosing one files every machine listed
 * in the pool under it (devices.routing_pool), so the composer offers the pool
 * to that team's sessions and to no other's. Reserved machines are filed too
 * and take pool work once their reservation ends.
 */
export function PoolTeamControl({ pool }: { pool: MachinePool<Device> }) {
  const t = useT();
  const teams = useInboxStore((s) => s.teams);
  const setRoutingPool = useInboxStore((s) => s.setRoutingPool);
  const file = (machines: Device[], to: RoutingPool | null) => machines.forEach((d) => setRoutingPool(d.device_id, to));
  const unfiled = pool.team ? pool.machines.filter((d) => !d.routing_pool) : [];
  return (
    <span className="flex items-center gap-2 text-meta text-sol-text-muted" data-pool-team={pool.team ?? ""}>
      <label className="flex items-center gap-2">
        {t("Team")}
        <select
          className={FIELD}
          value={pool.team ?? ""}
          onChange={(e) => file(pool.machines, e.target.value ? { team: e.target.value, name: pool.name } : null)}
        >
          <option value="">{t("None")}</option>
          {teams.map((x) => <option key={x._id} value={x._id}>{x.name}</option>)}
        </select>
      </label>
      {unfiled.length > 0 && (
        <Button size="sm" variant="ghost" className="h-7 px-2 text-meta" title={unfiled.map(deviceDisplayName).join(", ")} onClick={() => file(unfiled, { team: pool.team!, name: pool.name })}>
          {t("Add {count}", { count: unfiled.length })}
        </Button>
      )}
    </span>
  );
}

/** One machine's pool: move it to another, or out of them all. */
export function DevicePoolControl({ d }: { d: Device }) {
  const t = useT();
  const { devices } = useDevices();
  const teams = useInboxStore((s) => s.teams);
  const setRoutingPool = useInboxStore((s) => s.setRoutingPool);
  const pools: RoutingPool[] = [];
  for (const { routing_pool: p } of devices) if (p && !pools.some((x) => samePool(x, p))) pools.push(p);
  if (!pools.length) return null;
  return (
    <label className="mt-3 flex items-center gap-2 text-meta text-sol-text-muted" data-device-pool>
      {t("Pool")}
      <select
        className={FIELD}
        value={d.routing_pool ? pools.findIndex((p) => samePool(p, d.routing_pool)) : ""}
        onChange={(e) => setRoutingPool(d.device_id, e.target.value ? pools[Number(e.target.value)]! : null)}
      >
        <option value="">{t("None")}</option>
        {pools.map((p, i) => <option key={`${p.team}:${p.name}`} value={i}>{`${p.name} · ${teams.find((x) => x._id === p.team)?.name ?? ""}`}</option>)}
      </select>
    </label>
  );
}
