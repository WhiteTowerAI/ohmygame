// Pieces the pages share.
import type { ReactNode } from "react";
import { useGenerating } from "../engine.ts";
import { t } from "../i18n.ts";
import { Spinner } from "../ui/index.ts";

/** The project page's top bar, until it takes OhMyGame's project frame (M7 task 3d). */
export function Bar({ children }: { children: ReactNode }) {
  return <header className="flex h-[60px] items-center gap-3">{children}</header>;
}

/** "2 generating", while paid jobs run anywhere. */
export function Generating({ paid }: { paid: Set<string> }) {
  const count = useGenerating(paid).length;
  if (!count) return null;
  return (
    <span className="generating" role="status">
      <Spinner size={14} />
      {t("projects.generating", { count })}
    </span>
  );
}
