"use client";
// What a change's public link shows, under the link's own switch (docs/architecture/changes.md CH14): exactly the title
// and the summary anyone with it reads. A link keeps the words it was turned on with. When the change's own have changed
// since, the new ones stand under them, and one press, with both in view, puts them on the link.
import { publicChangeWords, type PublicChangeWords } from "@codecast/shared/contracts/codeChange";
import { useT } from "../../../hooks/useI18n";
import type { CodeChangeView } from "../../../lib/changes/record";
import { useInboxStore } from "../../../store/inboxStore";
import { Button } from "../../ui/button";
import { refused } from "../../../lib/changes/refused";

export function SharedWords({ change }: { change: CodeChangeView }) {
  const t = useT();
  const share = useInboxStore((s) => s.shareCodeChange);
  const next = publicChangeWords(change);
  const token = change.share_token;
  const shown = (token && change.shared_words) || next;
  const moved = shown.title !== next.title || shown.summary !== next.summary;
  return (
    <>
      <Words of={shown} label={t("Shows")} name="shown" />
      {moved && token ? (
        <>
          <Words of={next} label={t("Now reads")} name="next" />
          <Button size="xs" variant="outline" className="mt-2" onClick={() => { share(change.short_id, token).catch(refused); }}>{t("Show the new words")}</Button>
        </>
      ) : null}
    </>
  );
}

function Words({ of, label, name }: { of: PublicChangeWords; label: string; name: "shown" | "next" }) {
  return (
    <div className="cho-shared" data-change-shared-words={name}>
      <span>{label}</span>
      <b>{of.title}</b>
      {of.summary ? <p>{of.summary}</p> : null}
    </div>
  );
}
