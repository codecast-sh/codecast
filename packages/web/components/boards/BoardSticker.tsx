import { memo } from "react";
import { elementBox } from "@codecast/shared/artifacts/board";
import { useInboxStore } from "../../store/inboxStore";
import { AvatarImg } from "../../lib/avatarCache";
import { RoleFace } from "../org/RoleFace";
import { whoOf } from "./boardStickerWho";
import type { BoardEl } from "./boardTypes";

/** A face sticker (`stamp @handle`): the person's photo or the role's face in a circle, their name under it. */
export const BoardSticker = memo(function BoardSticker({ el }: { el: BoardEl }) {
  const handle = String(el.who);
  // A signature of what the face shows, so roster churn elsewhere re-renders nothing.
  const sig = useInboxStore((s) => {
    const w = whoOf(s, handle);
    return `${w.kind}|${w.name}|${w.kind === "person" ? w.image ?? "" : w.kind === "role" ? w.id : ""}`;
  });
  const [kind, name, ref] = sig.split("|");
  const size = elementBox(el).w;
  const initial = (
    <span className="board-sticker-initial" style={{ fontSize: size * 0.42 }}>
      {name.charAt(0).toUpperCase()}
    </span>
  );
  return (
    <div className="board-sticker-face" style={{ width: size, height: size }}>
      {kind === "person" ? (
        <AvatarImg src={ref || undefined} alt={name} draggable={false} fallback={initial} />
      ) : kind === "role" ? (
        <RoleFace role={{ _id: ref, handle }} size={size - 6} title={name} />
      ) : (
        initial
      )}
      <span className="board-sticker-name">{name}</span>
    </div>
  );
});
