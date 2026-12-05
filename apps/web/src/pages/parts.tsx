// Pieces the pages share.
import { type ReactNode, useState } from "react";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { useGenerating } from "../engine.ts";
import { copyText } from "../clipboard.ts";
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
      <Empty fill art={<BrandLogo size={40} />} title={title} description={description} action={action} />
    </main>
  );
}

/** A command to copy, in a line of its own. */
export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!(await copyText(command))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="copy-command">
      <code>{command}</code>
      <IconButton size="sm" label={copied ? t("common.copied") : t("common.copy")} onClick={() => void copy()}>
        {copied ? <Check size="md" /> : <Copy size="md" />}
      </IconButton>
    </div>
  );
}
