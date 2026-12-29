"use client";
// /i/<token>: a closed picture opened by its address. People of its workspace
// see it, a visitor is asked to sign in and comes back here, and everyone else
// gets the same words whether the picture exists or not.
import { useParams } from "next/navigation";
import { isClosedPictureToken } from "@codecast/shared/contracts/closedPictures";
import { ClosedPictureBox } from "../../../components/ClosedPicture";
import { useClosedPicture } from "../../../hooks/useClosedPicture";

export default function ClosedPicturePage() {
  const token = String(useParams()?.token ?? "").toLowerCase();
  const { picture, retry } = useClosedPicture(isClosedPictureToken(token) ? token : null);
  const shown = isClosedPictureToken(token) || picture.state === "signed-out" ? picture : ({ state: "refused" } as const);
  return (
    <main className="flex min-h-screen items-center justify-center bg-sol-bg p-4">
      {shown.state === "ready"
        ? <img src={shown.url} alt="" className="max-h-[92vh] max-w-full rounded object-contain" />
        : shown.state === "loading" ? null : <ClosedPictureBox picture={shown} onRetry={retry} />}
    </main>
  );
}
