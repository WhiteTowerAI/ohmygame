// Pieces both pages share.
import { Spinner } from "@pawkit/ui";
import type { ReactNode } from "react";
import { useGenerating } from "../engine.ts";

export function Bar({ children }: { children: ReactNode }) {
  return <header className="flex h-[60px] items-center gap-3">{children}</header>;
}

export function Mark() {
  return (
    <div className="flex items-center gap-2 text-[15px] font-semibold">
      <i className="inline-block size-[18px] rounded-[5px] bg-accent" />
      OhMyGame
    </div>
  );
}

/** "2 generating", while paid jobs run anywhere. */
export function Generating({ paid }: { paid: Set<string> }) {
  const count = useGenerating(paid).length;
  if (!count) return null;
  return (
    <div className="flex items-center gap-1.5 text-[13px] text-fg-2 max-[700px]:hidden">
      <Spinner className="size-3.5" />
      {count} generating
    </div>
  );
}
