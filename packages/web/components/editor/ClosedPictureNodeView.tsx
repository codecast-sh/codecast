import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { PictureImg } from "../ClosedPicture";

/** A closed picture in a doc: the one messages draw, so it follows a renewed sign-in and its box can sign in or try again. */
export function ClosedPictureNodeView({ node, extension }: NodeViewProps) {
  return (
    <NodeViewWrapper>
      <PictureImg src={node.attrs.src} alt={node.attrs.alt ?? ""} title={node.attrs.title ?? undefined} className={extension.options.HTMLAttributes.class} />
    </NodeViewWrapper>
  );
}
