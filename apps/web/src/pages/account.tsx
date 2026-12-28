// The account, at the foot of the sidebar as in OhMyGame: who is signed in, or a way to sign in. The engine holds
// the sign-in (H7); this only asks it. On a paired phone only the emailed code works: a browser sign-in comes back
// to the computer's 127.0.0.1.
import { type FormEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usdQuotas } from "@omg/protocol";
import mark from "../brand/mark.svg";
import { useCopied } from "../clipboard.ts";
import { engine, isLocal, onNewEvents, onResync } from "../engine.ts";
import { navigate } from "../app.tsx";
import { t } from "../i18n.ts";
import { setTelemetryAccount } from "../telemetry.ts";
import { Check, ChevronRight, Copy, ExternalLink, Gamepad2, InfoCircle, LogIn, Settings, Spinner, UserRound } from "../icons.ts";
import { shortcut } from "../command-menu.tsx";
import { includedUsagePercent, money, refreshAccountBilling, useRelayStore } from "../relay-store.ts";
import { Avatar, Button, Dialog, DropdownMenu, Field, Input, type MenuEntry, Separator } from "../ui/index.ts";

export interface User {
  id: string;
  email?: string;
  name?: string;
  avatarUrl?: string;
}

export function sameUser(a: User | null | undefined, b: User | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.email === b.email && a.name === b.name && a.avatarUrl === b.avatarUrl;
}

/** Signed in or not; undefined until the engine has said. */
let known: User | null | undefined;
let userVersion = 0;
let refreshingUser: Promise<void> | undefined;
const listeners = new Set<(user: User | null) => void>();

function publishUser(user: User | null): void {
  userVersion++;
  refreshingUser = undefined;
  if (user) recentEmailOtp = undefined;
  if (known !== undefined && sameUser(known, user)) return;
  known = user;
  setTelemetryAccount(user?.id ?? null);
  for (const listener of listeners) listener(known);
}

function refreshUser(force = false): Promise<void> {
  if (force) {
    userVersion++;
    refreshingUser = undefined;
  }
  if (!refreshingUser) {
    const version = userVersion;
    const pending = engine
      .run("account_whoami", {})
      .then(
        (result) => {
          if (version !== userVersion) return;
          const data = result.data as { signedIn: boolean; user?: User } | undefined;
          if (data) publishUser(data.user ?? null);
        },
        () => {
          // On initial failure, resolve to signed-out so Account does not stay blank forever.
          if (version === userVersion && known === undefined) publishUser(null);
        },
      )
      .finally(() => {
        if (refreshingUser === pending) refreshingUser = undefined;
      });
    refreshingUser = pending;
  }
  return refreshingUser;
}

const onWindowFocus = () => void refreshUser();
let stopAccountEvents: (() => void) | undefined;
let stopAccountResync: (() => void) | undefined;

/** Renames the signed-in account's display name via `omg account rename` and broadcasts it everywhere. */
export async function renameAccount(name: string): Promise<User> {
  const data = (await engine.run("account_rename", { name })).data as { user?: User };
  if (data.user?.id && (!known || known.id === data.user.id)) publishUser(data.user);
  else await refreshUser(true);
  return data.user!;
}

export function useUser(): User | null | undefined {
  const [user, setUser] = useState(known);
  useEffect(() => {
    listeners.add(setUser);
    // Ref-count the shared focus, SSE, and resync listeners so unmounting one consumer never drops them for the rest.
    if (listeners.size === 1) {
      addEventListener("focus", onWindowFocus);
      stopAccountEvents = onNewEvents((event) => {
        if (event.type !== "account.changed") return;
        const data = event.data as { signedIn?: boolean; user?: User } | undefined;
        if (data && "signedIn" in data) publishUser(data.user ?? null);
        else void refreshUser(true);
      });
      stopAccountResync = onResync(() => void refreshUser(true));
    }
    // Another component may have asked between this one's render and now.
    if (known === undefined) void refreshUser();
    else setUser(known);
    return () => {
      listeners.delete(setUser);
      if (listeners.size === 0) {
        removeEventListener("focus", onWindowFocus);
        stopAccountEvents?.();
        stopAccountEvents = undefined;
        stopAccountResync?.();
        stopAccountResync = undefined;
      }
    };
  }, []);
  return user;
}

const message = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? t("account.unreachable");

// One sign-in dialog for the page, opened from the account menu or wherever signing in is needed.
let signInOpen = false;
const dialogListeners = new Set<() => void>();
export function openSignIn(): void {
  signInOpen = true;
  for (const listener of dialogListeners) listener();
}
function closeSignIn(): void {
  signInOpen = false;
  for (const listener of dialogListeners) listener();
}

export function SignInHost() {
  const open = useSyncExternalStore(
    (changed) => {
      dialogListeners.add(changed);
      return () => dialogListeners.delete(changed);
    },
    () => signInOpen,
  );
  const user = useUser();
  // Signed in meanwhile, by this dialog or the command line.
  useEffect(() => {
    if (user) closeSignIn();
  }, [user]);
  return open ? <SignInDialog onClose={closeSignIn} /> : null;
}

/** Signs out here, and everywhere the page shows who is signed in. */
export async function signOut(): Promise<void> {
  await engine.run("account_logout", {}).catch(() => {});
  await refreshUser(true);
}

export function AccountMenu({ avatarSize, iconOnly = false }: { avatarSize: number; iconOnly?: boolean }) {
  const user = useUser();
  const relay = useRelayStore();
  const name = user ? (user.name ?? user.email ?? t("account.you")) : user === undefined ? t("sidebar.loadingAccount") : t("sidebar.signIn");
  // Trigger stays clean for every user (open-source restraint: zero sidebar badges).
  const face = (
    <>
      {user ? (
        <span className="sidebar-avatar" style={{ width: avatarSize, height: avatarSize }}>
          <Avatar name={name} src={user.avatarUrl} size={avatarSize} />
        </span>
      ) : (
        <span className="sidebar-guest" style={{ width: avatarSize, height: avatarSize }} aria-hidden="true">
          <UserRound size="md" />
        </span>
      )}
      <span className="sidebar-item-label" title={iconOnly ? undefined : name}>
        <strong>{name}</strong>
      </span>
    </>
  );

  // Lazy silent billing check only when an authenticated user opens the menu (zero startup traffic).
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open || !user?.id || relay.billingUnsupported) return;
      if (relay.userId !== user.id || !relay.billing || Date.now() - relay.billingFetchedAt >= 120_000) {
        void refreshAccountBilling(user.id, { silent: true });
      }
    },
    [relay.billing, relay.billingFetchedAt, relay.billingUnsupported, relay.userId, user?.id],
  );

  // Only show the compact quota summary inside the opened menu for active subscribers; free/BYOK users see zero upsell.
  const subscribedBilling = user?.id && relay.userId === user.id ? relay.billing : undefined;
  const currentPlan = subscribedBilling?.current ?? null;
  const paymentIssue = subscribedBilling?.payment_issue ?? null;
  const quotas = user?.id && relay.userId === user.id ? relay.quotas : undefined;
  const { included } = usdQuotas(quotas);

  const menuHeader = currentPlan
    ? (close: () => void) => {
        const usedPct = included ? includedUsagePercent(included) : 0;
        const settledPct = included && included.totalUsd > 0 ? Math.min(100, (included.usedUsd / included.totalUsd) * 100) : 0;
        const reservedPct = included && included.totalUsd > 0 ? Math.min(100 - settledPct, (included.reservedUsd / included.totalUsd) * 100) : 0;
        const exhausted = Boolean(included && included.remainingUsd <= 0 && included.totalUsd > 0);
        const tone = paymentIssue || exhausted || usedPct >= 95 ? " is-danger" : usedPct >= 80 ? " is-warning" : "";
        return (
          <div className="account-menu-quota-wrap">
            <button
              type="button"
              className="account-menu-quota"
              onClick={() => {
                close();
                navigate("/settings/account");
              }}
            >
              <div className="account-menu-quota-top">
                <strong className="account-menu-quota-plan">{currentPlan.plan_name}</strong>
                <span className="account-menu-quota-amount">
                  {paymentIssue
                    ? t("settings.account.paymentIssueStatusPastDue")
                    : included
                      ? exhausted
                        ? t("settings.account.includedUsageExhausted")
                        : t("settings.ownBalance", { amount: money(included.remainingUsd) })
                      : ""}
                </span>
              </div>
              {included && !paymentIssue ? (
                <span className={`account-menu-quota-bar${tone}`} aria-hidden="true">
                  <span className="is-used" style={{ width: `${settledPct}%` }} />
                  {reservedPct > 0 ? <span className="is-reserved" style={{ width: `${reservedPct}%` }} /> : null}
                </span>
              ) : null}
              <div className="account-menu-quota-foot">
                <span>
                  {paymentIssue
                    ? t("settings.account.manageBilling")
                    : included
                      ? t("settings.account.percentUsed", { percent: Math.round(usedPct) })
                      : t("settings.subscription")}
                </span>
                <span className="account-menu-quota-link">
                  {t("settings.nav.account")}
                  <ChevronRight size="xs" aria-hidden="true" />
                </span>
              </div>
            </button>
          </div>
        );
      }
    : undefined;

  // As OhMyGame's account menu: signed out it leads with signing in; signing out is on the Account page. My games is
  // the account's community page, where its games are edited and unpublished.
  const settings: MenuEntry = { label: t("account.settings"), icon: <Settings size="md" />, shortcut: shortcut(","), onSelect: () => navigate("/settings") };
  const about: MenuEntry = { label: t("sidebar.about"), icon: <InfoCircle size="md" />, onSelect: () => navigate("/settings/about") };
  const items: MenuEntry[] = user
    ? [
        settings,
        { label: t("sidebar.account"), icon: <UserRound size="md" />, onSelect: () => navigate("/settings/account") },
        { label: t("community.myGames"), icon: <Gamepad2 size="md" />, onSelect: () => navigate(`/community/creators/${encodeURIComponent(user.id)}`) },
        "separator",
        about,
      ]
    : [{ label: t("sidebar.signIn"), icon: <LogIn size="md" />, onSelect: openSignIn }, settings, "separator", about];
  return (
    <DropdownMenu
      placement="top-start"
      items={items}
      header={menuHeader}
      onOpenChange={handleOpenChange}
      trigger={(props) => (
        <button type="button" {...props} className="sidebar-account" aria-label={name} title={iconOnly ? name : undefined} disabled={user === undefined}>
          {face}
        </button>
      )}
    />
  );
}

/** OhMyGame's sign-in dialog (sign-in-dialog.tsx), asking the engine instead of the app. */
function SignInDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      className="sign-in-dialog"
      title={
        <span className="sign-in-heading">
          <img src={mark} alt="" />
          <span>{t("signIn.title")}</span>
        </span>
      }
    >
      <SignInForm />
    </Dialog>
  );
}

/** Supabase lets an email address ask for a new code once a minute by default. */
const EMAIL_RESEND_SECONDS = 60;
/** Remembered across closing and reopening the dialog so checking email does not trap the user in a 429 cooldown. */
let recentEmailOtp: { email: string; until: number; active: boolean } | undefined;

export function SignInForm() {
  const initialOtp = recentEmailOtp?.active ? recentEmailOtp : undefined;
  const [email, setEmail] = useState(() => initialOtp?.email ?? "");
  const [sentTo, setSentTo] = useState<string | undefined>(() => initialOtp?.email);
  const [code, setCode] = useState("");
  const [resendSeconds, setResendSeconds] = useState(() => (initialOtp ? Math.max(0, Math.ceil((initialOtp.until - Date.now()) / 1000)) : 0));
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [fallbackUrl, setFallbackUrl] = useState<string>();
  const waiting = useRef<AbortController>(undefined);
  const job = useRef<string>(undefined);
  const { copied, copy } = useCopied();

  useEffect(() => {
    if (resendSeconds <= 0) return;
    const timer = setTimeout(() => setResendSeconds((seconds) => seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendSeconds]);

  const stopWaiting = (cancelJob = true) => {
    waiting.current?.abort();
    waiting.current = undefined;
    if (cancelJob && job.current) void engine.cancel(job.current).catch(() => {});
    job.current = undefined;
    setFallbackUrl(undefined);
  };
  // Closing the dialog stops waiting for the browser, without cancelling an already-completed sign-in's profile sync.
  useEffect(() => () => stopWaiting(!known), []);

  const attempt = async (what: string, work: (signal: AbortSignal) => Promise<unknown>) => {
    const controller = new AbortController();
    waiting.current = controller;
    setBusy(what);
    setFailed(undefined);
    setFallbackUrl(undefined);
    try {
      await work(controller.signal);
    } catch (cause) {
      // Cancelled here: nothing went wrong.
      if (!(cause instanceof DOMException && cause.name === "AbortError") && (cause as { body?: { code?: string } }).body?.code !== "cancelled") setFailed(message(cause));
    }
    if (waiting.current === controller) waiting.current = undefined;
    setBusy(undefined);
    setFallbackUrl(undefined);
  };

  const withBrowser = (provider: "github" | "google") =>
    attempt(provider, async (signal) => {
      // Answered at once with the running job, so it can be cancelled; surface the authorize link if browser launch failed.
      await engine.run(
        "account_login",
        { with: provider },
        {
          wait: 0,
          signal,
          onProgress: (running) => {
            job.current = running.id;
            const match = /https?:\/\/\S+/.exec(running.progress?.message ?? "");
            if (match) setFallbackUrl(match[0]);
          },
        },
      );
      job.current = undefined;
      await refreshUser(true);
    });

  const sendCode = (to: string) =>
    attempt("email", async (signal) => {
      try {
        await engine.run("account_login", { with: to }, { signal });
      } catch (cause) {
        const body = (cause as { body?: { code?: string; message?: string } }).body;
        if (sentTo && body?.code === "unavailable" && body.message) {
          const wait = /(?:in|after)\s+(\d+)\s*s(?:econds?)?/i.exec(body.message);
          const seconds = wait ? Math.min(300, Math.max(1, Number(wait[1]))) : 0;
          if (seconds > 0) {
            recentEmailOtp = { email: to, until: Date.now() + seconds * 1000, active: true };
            setResendSeconds(seconds);
          }
        }
        throw cause;
      }
      recentEmailOtp = { email: to, until: Date.now() + EMAIL_RESEND_SECONDS * 1000, active: true };
      setSentTo(to);
      setCode("");
      setResendSeconds(EMAIL_RESEND_SECONDS);
    });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (sentTo)
      void attempt("code", async (signal) => {
        await engine.run("account_login", { with: sentTo, code: code.trim() }, { signal });
        await refreshUser(true);
      });
    else {
      const to = email.trim();
      const recent = recentEmailOtp;
      if (recent && recent.email.toLowerCase() === to.toLowerCase() && recent.until > Date.now()) {
        recent.active = true;
        setSentTo(to);
        setFailed(undefined);
        setResendSeconds(Math.max(1, Math.ceil((recent.until - Date.now()) / 1000)));
        return;
      }
      void sendCode(to);
    }
  };

  const pending = busy === "github" || busy === "google" ? busy : undefined;
  const provider = (which: "github" | "google", name: string) => (
    <Button variant="secondary" className="sign-in-provider" disabled={!!busy} aria-busy={pending === which} onClick={() => void withBrowser(which)}>
      {pending === which ? <Spinner size="md" aria-hidden="true" /> : which === "google" ? <GoogleIcon /> : <GitHubIcon />}
      <span>{t("signIn.continueWith", { provider: name })}</span>
    </Button>
  );
  return (
    <div className="sign-in-body">
      <p className="sign-in-description">{t("signIn.description")}</p>
      {isLocal() && (
        <>
          <div className="sign-in-actions">
            {provider("google", "Google")}
            {provider("github", "GitHub")}
          </div>
          <Separator label={t("signIn.or")} />
        </>
      )}
      <form className="sign-in-email" onSubmit={submit}>
        {sentTo ? (
          <>
            <p className="sign-in-status" role={pending ? undefined : "status"}>
              {t("signIn.codeSent", { email: sentTo })}
            </p>
            <Field label={t("signIn.code")}>
              {(field) => (
                <Input {...field} autoFocus maxLength={12} value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))} inputMode="numeric" autoComplete="one-time-code" disabled={!!busy} />
              )}
            </Field>
            <Button variant="primary" type="submit" className="sign-in-submit" disabled={!!busy || code.length < 4} icon={busy === "code" ? <Spinner size="md" aria-hidden="true" /> : undefined}>
              {t("signIn.verifyCode")}
            </Button>
            <div className="sign-in-email-links">
              <Button variant="ghost" size="sm" disabled={!!busy || resendSeconds > 0} onClick={() => void sendCode(sentTo)}>
                {resendSeconds > 0 ? t("signIn.resendIn", { seconds: resendSeconds }) : t("signIn.resendCode")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!!busy}
                onClick={() => {
                  if (recentEmailOtp) recentEmailOtp.active = false;
                  setSentTo(undefined);
                  setCode("");
                  setResendSeconds(0);
                  setFailed(undefined);
                }}
              >
                {t("signIn.changeEmail")}
              </Button>
            </div>
          </>
        ) : (
          <>
            <Field label={t("signIn.email")}>
              {(field) => (
                <Input {...field} type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" autoComplete="email" spellCheck={false} disabled={!!busy} />
              )}
            </Field>
            <Button variant="primary" type="submit" className="sign-in-submit" disabled={!!busy || !email.includes("@")} icon={busy === "email" ? <Spinner size="md" aria-hidden="true" /> : undefined}>
              {t("signIn.sendCode")}
            </Button>
          </>
        )}
      </form>
      {failed ? (
        <p className="sign-in-error" role="alert">
          {failed}
        </p>
      ) : pending ? (
        <div className="sign-in-pending">
          <p className="sign-in-status" role="status">
            {t("signIn.completeInBrowser", { provider: pending === "google" ? "Google" : "GitHub" })}
          </p>
          <div className="sign-in-pending-actions">
            {fallbackUrl ? (
              <>
                <a className="ui-button ui-button-secondary ui-button-sm" href={fallbackUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size="sm" />
                  <span>{t("settings.providerOpenBrowser")}</span>
                </a>
                <Button variant="ghost" size="sm" icon={copied ? <Check size="sm" /> : <Copy size="sm" />} onClick={() => void copy(fallbackUrl)}>
                  {copied ? t("common.copied") : t("common.copyLink")}
                </Button>
              </>
            ) : null}
            <Button variant="ghost" size="sm" onClick={() => stopWaiting(true)}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// OhMyGame's provider marks (sign-in-dialog.tsx).
function GoogleIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 18 18">
      <path fill="#4285f4" d="M17.64 9.205c0-.638-.057-1.252-.164-1.841H9v3.482h4.844a4.14 4.14 0 0 1-1.797 2.715v2.258h2.909c1.702-1.567 2.684-3.874 2.684-6.614Z" />
      <path fill="#34a853" d="M9 18c2.43 0 4.467-.806 5.956-2.181l-2.909-2.258c-.806.54-1.835.859-3.047.859-2.344 0-4.328-1.585-5.037-3.714H.956v2.332A9 9 0 0 0 9 18Z" />
      <path fill="#fbbc05" d="M3.963 10.706A5.414 5.414 0 0 1 3.682 9c0-.592.102-1.167.281-1.706V4.962H.956A9 9 0 0 0 0 9c0 1.452.347 2.827.956 4.038l3.007-2.332Z" />
      <path fill="#ea4335" d="M9 3.58c1.321 0 2.507.454 3.441 1.346l2.581-2.581C13.463.892 11.426 0 9 0A9 9 0 0 0 .956 4.962l3.007 2.332C4.672 5.165 6.656 3.58 9 3.58Z" />
    </svg>
  );
}

export function GitHubIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
      <path fill="currentColor" d="M12 .7a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2.02c-3.22.7-3.9-1.37-3.9-1.37-.53-1.34-1.29-1.7-1.29-1.7-1.05-.72.08-.71.08-.71 1.16.08 1.77 1.2 1.77 1.2 1.04 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.74-1.55-2.57-.29-5.27-1.29-5.27-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.47.11-3.05 0 0 .97-.31 3.16 1.18a10.9 10.9 0 0 1 5.76 0c2.19-1.49 3.16-1.18 3.16-1.18.63 1.58.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.4-2.71 5.38-5.29 5.67.42.36.79 1.06.79 2.14v3.18c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .7Z" />
    </svg>
  );
}
