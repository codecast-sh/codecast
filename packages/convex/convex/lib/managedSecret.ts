// A Vault entry a registry owns (the key of a shared MCP server) is not the
// Vault's to show or change. The Vault's own entry points resolve a secret
// through `findSecret` and list through `rowsFor`, both of which drop these
// rows, so a member never reveals, replaces, deletes or approves one, an
// agent never reads one, and the daemon's redaction feed never carries one.
// Only the owning registry (convex/mcpServers.ts) writes it, and its admin-only
// key set and `rm` are the only ways a value changes or goes.
import type { Doc } from "../_generated/dataModel";

export const MANAGED_BY_MCP_SERVER = "mcp_server" as const;

type Managed = Pick<Doc<"secrets">, "managed_by">;

/** Whether a registry owns the row. */
export const isManaged = (row: Managed | null | undefined): boolean => !!row?.managed_by;

/** The rows the Vault itself may show or act on. */
export const vaultRows = <T extends Managed>(rows: T[]): T[] => rows.filter((r) => !isManaged(r));
