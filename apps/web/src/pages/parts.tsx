// Pieces the pages share.
import { type ReactNode } from "react";
import { framelessWindow, inShell } from "../appearance.ts";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { reconnectEngine, useCanManageHost, useEngineConnection, useGenerating } from "../engine.ts";
import { useCopied } from "../clipboard.ts";
import { t } from "../i18n.ts";
import { Check, Copy, ExternalLink, TriangleAlert } from "../icons.ts";
import type { AgentRow } from "./settings-agents.tsx";
import { Button, Empty, IconButton, Spinner } from "../ui/index.ts";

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

/** A program set in Settings may not be on the PATH: sign in with it. */
export function agentSignInCommand(agent: AgentRow) {
  if (!agent.programSet) return agent.install?.signIn;
  const binary = /\s/.test(agent.programSet) && !/^".*"$/.test(agent.programSet) ? `"${agent.programSet}"` : agent.programSet;
  return agent.install?.signIn.replace(/^\S+/, binary);
}

export function AgentInstall({ title, install }: { title: string; install: NonNullable<AgentRow["install"]> }) {
  return (
    <div className="agent-install-row">
      <div className="agent-install-head">
        <strong>{title}</strong>
        <a href={install.url} target="_blank" rel="noreferrer">
          {t("chat.installGuide")}
          <ExternalLink size="sm" />
        </a>
      </div>
      <CopyCommand command={install.command} />
    </div>
  );
}

/** Floating status banner shown only when the engine connection drops after consecutive reconnect failures. */
export function EngineConnectionBanner() {
  const connection = useEngineConnection();
  const local = useCanManageHost();
  if (connection.status === "connected") return null;
  if (connection.status === "reconnecting") {
    return (
      <div className="engine-banner is-reconnecting" role="status" aria-live="polite" data-native-preview-overlay="">
        <span className="engine-banner-icon" aria-hidden="true">
          <Spinner size={14} />
        </span>
        <span className="engine-banner-title">{t("engine.reconnecting")}</span>
      </div>
    );
  }
  const desktop = inShell();
  const detail = desktop ? connection.error : local ? <WithCommand text="engine.disconnectedBrowserHint" command="omg open" /> : t("engine.disconnectedPhone");
  return (
    <div className="engine-banner is-disconnected" role="alert" data-native-preview-overlay="">
      <span className="engine-banner-icon" aria-hidden="true">
        <TriangleAlert size="sm" />
      </span>
      <span className="engine-banner-copy">
        <span className="engine-banner-title">{t("engine.disconnected")}</span>
        {detail ? <span className="engine-banner-detail">{detail}</span> : null}
      </span>
      <span className="engine-banner-actions">
        {desktop && connection.canStopOther ? (
          <>
            <Button size="sm" variant="primary" onClick={() => void reconnectEngine({ stopFirst: true })}>
              {t("engine.stopAndRestart")}
            </Button>
            <Button size="sm" onClick={() => void reconnectEngine()}>
              {t("common.retry")}
            </Button>
          </>
        ) : (
          <Button size="sm" variant="primary" onClick={() => void reconnectEngine()}>
            {t(desktop ? "engine.restart" : "common.retry")}
          </Button>
        )}
      </span>
    </div>
  );
}
