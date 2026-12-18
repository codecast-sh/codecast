// Secrets in Cmd+K (docs/architecture/vault.md "Surfaces"): type a secret's
// name, env var or site and open it in the Vault, or copy what it holds (a
// key's value, a login's password, its current 2FA code) without opening the
// page. A copy is a reveal like the panel's: recorded on the server and
// confirmed with a passkey when the secret has it on. The text goes straight to
// the clipboard and is never kept. A tab an agent drives gets no copy rows.
import { Fragment, useMemo } from "react";
import { useAction } from "convex/react";
import { Command as CommandPrimitive } from "cmdk";
import { Copy, KeyRound } from "lucide-react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import { NOT_CONFIRMED, totp, type LoginPayload, type SecretMeta } from "@codecast/shared/contracts/secrets";
import { useSecrets } from "../../hooks/useSyncSecrets";
import { usePresence, withPresence } from "../../lib/passkeyPresence";
import { useAgentDrivenTab } from "../../lib/agentTabGuard";
import { PALETTE_ORG, paletteNamedValue } from "../../lib/paletteActions";
import { copyToClipboardWhenReady } from "../../lib/utils";
import { KindGlyph } from "./parts";
import { matchPaletteSecrets } from "./vaultModel";

type Copyable = { field: "value" | "password" | "otp"; label: string };

/** What a row can copy from the palette: a key's value, a login's password and, with a seed, its 2FA code. */
function copyables(row: SecretMeta): Copyable[] {
  if (row.kind === "key") return [{ field: "value", label: "Copy value" }];
  if (row.kind !== "login") return [];
  return [{ field: "password", label: "Copy password" }, ...(row.has_otp ? [{ field: "otp" as const, label: "Copy 2FA code" }] : [])];
}

export function PaletteSecrets({ query, groupClass, itemClass, onOpen, onClose }: { query: string; groupClass: string; itemClass: string; onOpen: (path: string) => void; onClose: () => void }) {
  const rows = useSecrets();
  const matches = useMemo(() => matchPaletteSecrets(rows, query), [rows, query]);
  const reveal = useAction(api.secrets.reveal);
  const confirm = usePresence();
  const agentTab = useAgentDrivenTab();
  if (!matches.length) return null;

  const copy = (row: SecretMeta, what: Copyable) => {
    onClose();
    const text = withPresence(() => confirm("reveal", row._id), (grant?: string) => reveal({ ref: row._id, grant }), !!row.touch_id).then(async (res: any) => {
      if (res === NOT_CONFIRMED) return null;
      if (res?.error) throw new Error(res.error);
      const p = res.payload as LoginPayload & { value?: string };
      if (what.field === "otp") return p.totp_seed ? (await totp(p.totp_seed)).code : null;
      return (what.field === "password" ? p.password : p.value) ?? null;
    });
    copyToClipboardWhenReady(text)
      .then((done) => done && toast.success(`Copied ${row.name}${what.field === "otp" ? " 2FA code" : ""}`))
      .catch((e) => toast.error(`${row.name} was not copied: ${(e as Error).message}`));
  };

  return (
    <CommandPrimitive.Group heading="Vault" className={groupClass}>
      {matches.map((row) => (
        <Fragment key={row._id}>
          <CommandPrimitive.Item
            value={`${paletteNamedValue(PALETTE_ORG, row.name, [row.short_id, ...(row.env ?? []), ...(row.sites ?? []), "vault secret"].join(" "))}|||${row._id}`}
            data-palette-type="secret" data-palette-id={row._id} data-palette-title={row.name}
            onSelect={() => onOpen(`/vault?s=${row.short_id}`)}
            className={itemClass}
          >
            <KindGlyph kind={row.kind} size={14} />
            <span className="truncate flex-1 font-mono">{row.name}</span>
            <span className="truncate text-meta text-sol-text-dim">{row.env?.[0] ?? row.sites?.[0] ?? row.short_id}</span>
          </CommandPrimitive.Item>
          {!agentTab && copyables(row).map((c) => (
            <CommandPrimitive.Item
              key={c.field}
              value={`${paletteNamedValue(PALETTE_ORG, `${c.label} ${row.name}`, `${row.name} copy`)}|||${row._id}-${c.field}`}
              data-palette-type="secret-copy" data-palette-id={`${row._id}-${c.field}`}
              onSelect={() => copy(row, c)}
              className={itemClass}
            >
              {c.field === "otp" ? <KeyRound className="w-4 h-4 shrink-0 text-sol-text-dim" /> : <Copy className="w-4 h-4 shrink-0 text-sol-text-dim" />}
              <span className="truncate flex-1">{c.label} <span className="font-mono text-sol-text-muted">{row.name}</span></span>
            </CommandPrimitive.Item>
          ))}
        </Fragment>
      ))}
    </CommandPrimitive.Group>
  );
}
