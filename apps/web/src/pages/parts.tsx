// Pieces the pages share.
import { type ReactNode } from "react";
import { framelessWindow } from "../appearance.ts";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { useGenerating } from "../engine.ts";
import { useCopied } from "../clipboard.ts";
import { t } from "../i18n.ts";
import { Check, Copy } from "../icons.ts";
import { Empty, IconButton, Spinner } from "../ui/index.ts";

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
      {framelessWindow() ? <div className="window-drag-region" style={{ left: 0 }} aria-hidden="true" data-tauri-drag-region /> : null}
      <Empty fill art={<BrandLogo size={40} />} title={title} description={description} action={action} />
    </main>
  );
}

/** A command to copy, in a line of its own. */
export function CopyCommand({ command }: { command: string }) {
  const { copied, copy } = useCopied();
  return (
    <div className="copy-command">
      <code>{command}</code>
      <IconButton size="sm" className={copied ? "is-copied" : undefined} label={copied ? t("common.copied") : t("common.copy")} onClick={() => void copy(command)}>
        {copied ? <Check size="md" /> : <Copy size="md" />}
      </IconButton>
    </div>
  );
}
