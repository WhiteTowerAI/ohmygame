// Inline GitHub Device Flow prompt shown when AddPlugin / AddSkill hits GitHub's 403/429 rate limit.
import { useEffect, useRef, useState } from "react";
import { copyText } from "../clipboard.ts";
import { engine, useCanManageHost } from "../engine.ts";
import { t } from "../i18n.ts";
import { Check, Copy, ExternalLink, Spinner } from "../icons.ts";
import { Alert, Button, IconButton } from "../ui/index.ts";
import { GitHubIcon } from "./account.tsx";

interface GitHubView { login?: string; signIn?: { code: string; url: string }; problem?: string }
export interface GitHubRetryError { error: unknown; retry?: () => void }

const errorText = (cause: unknown) => (cause as { body?: { message?: string } } | undefined)?.body?.message ?? (cause instanceof Error ? cause.message : String(cause));

export const rateLimitKind = (cause: unknown): "unauthenticated" | "authenticated" | false => {
  const body = (cause as { body?: { reason?: string; next?: string } } | undefined)?.body;
  return body?.reason === "github_rate_limit" ? (body.next === "omg github login" ? "unauthenticated" : "authenticated") : false;
};

export function GitHubRateLimitNotice({ failed, disabled }: { failed: GitHubRetryError; disabled?: boolean }) {
  const kind = rateLimitKind(failed.error);
  const canManage = useCanManageHost();
  const [signIn, setSignIn] = useState<{ code: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [authError, setAuthError] = useState<string>();
  const mountedRef = useRef(true);
  const firedRef = useRef(false);
  const retryRef = useRef(failed.retry);
  retryRef.current = failed.retry;

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    if (!signIn || busy) return;
    let active = true;
    let inFlight = false;
    const poll = async () => {
      if (!active || inFlight || firedRef.current) return;
      inFlight = true;
      try {
        const view = (await engine.run("github_status", {})).data as GitHubView;
        if (!active || firedRef.current) return;
        if (view.signIn) {
          setAuthError(undefined);
          setSignIn((prev) => (prev?.code === view.signIn!.code && prev.url === view.signIn!.url ? prev : view.signIn));
          return;
        }
        setSignIn(undefined);
        if (view.problem) setAuthError(view.problem);
        else if (view.login) { firedRef.current = true; retryRef.current?.(); }
      } catch (cause) { if (active) setAuthError(errorText(cause)); }
      finally { inFlight = false; }
    };
    const timer = window.setInterval(() => void poll(), 2000);
    const onFocus = () => { if (!document.hidden) void poll(); };
    window.addEventListener("focus", onFocus);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("focus", onFocus); };
  }, [signIn, busy]);

  if (kind === "authenticated" || (kind === "unauthenticated" && !canManage)) return <Alert tone="danger" title={t(kind === "authenticated" ? "githubRateLimit.authenticatedTitle" : "githubRateLimit.title")}>{errorText(failed.error)}</Alert>;
  if (kind !== "unauthenticated") return null;

  const open = (pending: { code: string; url: string }) => { void copyText(pending.code); window.open(pending.url, "_blank", "noopener"); };
  const connect = async () => {
    setBusy(true); setAuthError(undefined); firedRef.current = false;
    try {
      const current = (await engine.run("github_status", {})).data as GitHubView;
      const next = current.login || current.signIn ? current : ((await engine.run("github_login", { background: true })).data as GitHubView);
      if (!mountedRef.current) return;
      if (next.signIn) { setSignIn(next.signIn); open(next.signIn); }
      else if (next.problem) setAuthError(next.problem);
      else if (next.login) { firedRef.current = true; retryRef.current?.(); }
    } catch (cause) { if (mountedRef.current) setAuthError(errorText(cause)); }
    finally { if (mountedRef.current) setBusy(false); }
  };
  const copy = async (code: string) => { if (await copyText(code)) { setCopied(true); window.setTimeout(() => mountedRef.current && setCopied(false), 1500); } };

  return (
    <div className="github-rate-limit">
      <Alert tone="danger" title={t("githubRateLimit.title")} action={!signIn ? <Button size="sm" variant="primary" icon={busy ? <Spinner size="sm" /> : <GitHubIcon />} disabled={disabled || busy} onClick={() => void connect()}>{t("settings.account.githubSignIn")}</Button> : undefined}>{t("githubRateLimit.hint")}</Alert>
      {signIn ? (
        <div className="settings-github-code">
          <span>{t("settings.account.githubEnterCode")}</span>
          <code>{signIn.code}</code>
          <IconButton size="sm" label={copied ? t("common.copied") : t("common.copy")} onClick={() => void copy(signIn.code)}>{copied ? <Check size="sm" /> : <Copy size="sm" />}</IconButton>
          <Button size="sm" variant="primary" icon={<ExternalLink size="sm" />} onClick={() => open(signIn)}>{t("skillPublish.openGitHub")}</Button>
          <span className="github-rate-limit-wait"><Spinner size="sm" /> {t("githubRateLimit.waiting")}</span>
        </div>
      ) : null}
      {authError ? <Alert tone="danger" title={authError} /> : null}
    </div>
  );
}
