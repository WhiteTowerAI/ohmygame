// Pieces the pages share.
import type { ReactNode } from "react";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { useGenerating } from "../engine.ts";
import { t } from "../i18n.ts";
import { Empty, Spinner } from "../ui/index.ts";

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

/** A text with a command in it, the command set as code. The key holds `{{command}}`. */
export function WithCommand({ text, command }: { text: string; command: string }) {
  const [before, after] = t(text, { command: "\u0000" }).split("\u0000");
  return (
    <>
      {before}
      <code>{command}</code>
      {after}
    </>
  );
}

/** A page of its own before the app: signing in, pairing. The mark, what is going on, and what to do. */
export function Gate({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <main className="gate-page">
      <Empty fill art={<BrandLogo size={40} />} title={title} description={description} action={action} />
    </main>
  );
}
