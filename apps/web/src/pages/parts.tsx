// Pieces both pages share.
import { Spinner } from "@pawkit/ui";
import { lazy, type ReactNode, Suspense } from "react";
import { pageSettled, useGenerating } from "../engine.ts";

// Loaded after the first screen, with its popover code: on a phone it would slow the first pictures (H3).
const Account = lazy(async () => {
  await pageSettled;
  return { default: (await import("./account.tsx")).Account };
});

/** The top bar; the account always ends it. */
export function Bar({ children }: { children: ReactNode }) {
  return (
    <header className="flex h-[60px] items-center gap-3">
      {children}
      <Suspense fallback={null}>
        <Account />
      </Suspense>
    </header>
  );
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
