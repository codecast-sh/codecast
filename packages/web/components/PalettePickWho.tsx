import { Command as CommandPrimitive } from "cmdk";
import type { PickWho } from "../hooks/usePickWhoRows";
import { useT } from "../hooks/useI18n";
import type { PalettePickTarget } from "../lib/palettePick";

/** The palette's People and Roles groups while it picks (hooks/usePickWhoRows). */
export function PalettePickWho({ rows, onPick, groupClass, itemClass }: { rows: PickWho[]; onPick: (target: PalettePickTarget) => void; groupClass: string; itemClass: string }) {
  const t = useT();
  return (["person", "role"] as const).map((kind) => {
    const mine = rows.filter((r) => r.kind === kind);
    return mine.length > 0 && (
      <CommandPrimitive.Group key={kind} heading={kind === "person" ? t("People") : t("Roles")} className={groupClass}>
        {mine.map((r) => {
          const hint = r.ringing ? t("Ringing") : r.o.hint;
          return (
            <CommandPrimitive.Item
              key={`pickwho-${r.kind}-${r.id}`}
              value={`__pick__ ${r.o.label}|||${r.kind}:${r.id}`}
              onSelect={() => onPick({ kind: r.kind, id: r.id, label: r.o.label })}
              className={itemClass}
            >
              <span className="flex w-4 flex-shrink-0 justify-center">{r.o.face}</span>
              <span className="truncate flex-1">{r.o.label}</span>
              {hint && <span className="text-meta text-sol-text-dim flex-shrink-0">{hint}</span>}
            </CommandPrimitive.Item>
          );
        })}
      </CommandPrimitive.Group>
    );
  });
}
