"use client";
import { useT } from "../../../hooks/useI18n";
import "./flowOutline.css";

/** What stands for the steps of a repository's flow reported by name alone: built on one its default branch does not hold. */
export function NoSteps() {
  const t = useT();
  return <p className="flv-desc" data-flow-no-steps>{t("No steps to show")}</p>;
}
