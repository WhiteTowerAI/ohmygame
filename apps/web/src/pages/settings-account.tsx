// Settings › Account: signed-in identity (avatar + inline display-name edit), sign-in methods link, OhMyGame credits
// with paginated history, daily free 3D quotas, and GitHub publishing account status.
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ago, engine } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { language, t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Check, Copy, ExternalLink, Pencil, RefreshCw, Spinner, User, X } from "../icons.ts";
import { Avatar, Button, IconButton, Input, Loading } from "../ui/index.ts";
import { GitHubIcon, openSignIn, renameAccount, signOut, useUser } from "./account.tsx";
import { failure, Group, Row } from "./settings.tsx";

const SIGN_IN_METHODS_URL = "https://account.ohmygame.ai/?open=sign-in-methods";

interface CloudQuota {
  key?: string;
  provider: string;
  capability: string;
  unit?: string;
  availability: "ready" | "sign_in_required" | "unavailable" | "personal_exhausted";
  message?: string;
  personal?: { limit: number | null; remaining: number | null; reserved?: number; resetsAt?: string };
}

/** `omg account usage`: the cloud's `/api/usage`, in dollars, plus optional free daily quotas. */
export interface Usage {
  summary: { total_spend: number; available_balance: number; total_requests: number };
  logs: { id: number | string; created_at: string; model: string; prompt_tokens: number; completion_tokens: number; amount: number }[];
  pagination?: { page: number; total: number; total_pages: number };
  quotas?: CloudQuota[];
  topUp: string;
}

/** Dollars as people read them: cents, and a little more for the small amounts one request costs. */
export const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

function formatReset(resetsAt?: string): string | undefined {
  if (!resetsAt) return undefined;
  const date = new Date(resetsAt);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(language(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

/** Inline display-name editor (pencil → input; Enter/Save submits `omg account rename`, Escape cancels). */
function AccountName({ name }: { name: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const pencil = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDraft(name);
  }, [name]);

  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    }
  }, [editing]);

  const cancel = () => {
    setEditing(false);
    setDraft(name);
    setError(undefined);
    requestAnimationFrame(() => pencil.current?.focus());
  };

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = draft.normalize("NFC").replace(/\s+/gu, " ").trim();
    if (!trimmed || trimmed === name) return cancel();
    if (Array.from(trimmed).length > 24) {
      setError(t("settings.account.nameLong"));
      return;
    }
    if (/[\p{Cc}\p{Cf}\p{Co}]/u.test(trimmed.replace(/\u200d/gu, ""))) {
      setError(t("settings.account.nameCharacters"));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await renameAccount(trimmed);
      setEditing(false);
      requestAnimationFrame(() => pencil.current?.focus());
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    return (
      <span className="settings-account-name">
        <strong>{name}</strong>
        <IconButton ref={pencil} size="sm" label={t("settings.account.rename")} onClick={() => setEditing(true)}>
          <Pencil size="sm" />
        </IconButton>
      </span>
    );
  }

  return (
    <form className="settings-account-rename" onSubmit={(event) => void save(event)}>
      <div className="settings-account-rename-row">
        <Input
          ref={input}
          size="sm"
          aria-label={t("settings.account.displayName")}
          value={draft}
          disabled={busy}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !isComposing(event)) {
              event.preventDefault();
              cancel();
            }
          }}
        />
        <IconButton type="submit" size="sm" label={t("common.save")} disabled={busy}>
          {busy ? <Spinner size="sm" /> : <Check size="sm" />}
        </IconButton>
        <IconButton size="sm" label={t("common.cancel")} disabled={busy} onClick={cancel}>
          <X size="sm" />
        </IconButton>
      </div>
      {error ? (
        <span className="settings-account-rename-error" role="alert">
          {error}
        </span>
      ) : null}
    </form>
  );
}

/** The account's credits: balance, 30-day spend, paginated request logs, refresh, and free daily 3D quotas. */
function Credits() {
  const [usage, setUsage] = useState<Usage>();
  const [logs, setLogs] = useState<Usage["logs"]>([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState<string>();
  const alive = useRef(true);
  const seq = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async (targetPage = 1) => {
    const requestId = ++seq.current;
    if (targetPage === 1) setLoading(true);
    else setLoadingMore(true);
    setFailed(undefined);
    try {
      const data = (await engine.run("account_usage", { page: targetPage })).data as Usage;
      if (!alive.current || requestId !== seq.current) return;
      setUsage((prev) => (targetPage === 1 ? data : { ...data, quotas: prev?.quotas ?? data.quotas }));
      setLogs((prev) => (targetPage === 1 ? data.logs : [...prev, ...data.logs.filter((entry) => !prev.some((existing) => existing.id === entry.id))]));
      setPage(targetPage);
    } catch (cause) {
      if (!alive.current || requestId !== seq.current) return;
      setFailed(failure(cause));
    } finally {
      if (alive.current && requestId === seq.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(1);
  }, [load]);

  const count = usage?.summary.total_requests ?? 0;
  const totalPages = usage?.pagination?.total_pages ?? 1;
  const hasMore = page < totalPages;
  const tokens = (value: number) => value.toLocaleString(language());
  const quotas = Array.isArray(usage?.quotas) ? usage.quotas.filter((each) => each?.personal && each.personal.remaining !== null) : [];

  return (
    <>
      <Group
        title={t("settings.credits")}
        actions={
          <div className="settings-account-group-actions">
            <IconButton size="sm" label={t("common.refresh")} disabled={loading || loadingMore} onClick={() => void load(1)}>
              <RefreshCw size="sm" className={loading ? "spin" : undefined} />
            </IconButton>
            <a className="ui-button ui-button-secondary ui-button-sm" href={usage?.topUp ?? "https://account.ohmygame.ai"} target="_blank" rel="noreferrer">
              {t("settings.addCredits")}
            </a>
          </div>
        }
      >
        {failed ? <Row title={t("settings.creditsFailed")} description={failed} /> : null}
        {!usage && !failed ? (
          <div className="settings-row">
            <span className="settings-row-text">
              <span>{t("common.loading")}</span>
            </span>
          </div>
        ) : null}
        {usage ? (
          <>
            <Row title={t("settings.balance")}>
              <span className="settings-credits-amount is-balance">{money(usage.summary.available_balance)}</span>
            </Row>
            <Row title={t("settings.spent")} description={count === 1 ? t("settings.oneRequest") : t("settings.requests", { count })}>
              <span className="settings-credits-amount">{money(usage.summary.total_spend)}</span>
            </Row>
            {logs.map((log) => (
              <Row key={log.id} title={log.model} description={[ago(log.created_at), t("settings.tokensInOut", { input: tokens(log.prompt_tokens), output: tokens(log.completion_tokens) })].join(" · ")}>
                <span className="settings-credits-amount">{money(log.amount)}</span>
              </Row>
            ))}
            {hasMore ? (
              <div className="settings-credits-more">
                <Button size="sm" variant="ghost" disabled={loadingMore} icon={loadingMore ? <Spinner size="sm" /> : undefined} onClick={() => void load(page + 1)}>
                  {t("settings.account.loadMore")}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </Group>
      {quotas.length ? (
        <Group title={t("settings.account.dailyQuotas")}>
          {quotas.map((quota) => {
            const limit = quota.personal?.limit ?? null;
            const remaining = quota.personal?.remaining ?? 0;
            const pct = limit && limit > 0 ? Math.max(0, Math.min(100, (remaining / limit) * 100)) : 0;
            const reset = formatReset(quota.personal?.resetsAt);
            const title = quota.capability === "3d" ? t("settings.account.free3dQuota") : `${quota.provider} (${quota.capability})`;
            return (
              <Row key={quota.key ?? `${quota.provider}:${quota.capability}`} title={title} description={reset ? t("settings.account.quotaResets", { time: reset }) : undefined}>
                <div className="settings-quota-cell">
                  <span className="settings-credits-amount">
                    {limit !== null ? `${remaining} / ${limit}` : remaining}
                  </span>
                  {limit && limit > 0 ? (
                    <span className="cloud-quota-meter settings-quota-meter" role="meter" aria-label={title} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={remaining}>
                      <span style={{ width: `${pct}%` }} />
                    </span>
                  ) : null}
                </div>
              </Row>
            );
          })}
        </Group>
      ) : null}
    </>
  );
}

interface GitHubView {
  login?: string;
  signIn?: { code: string; url: string };
  problem?: string;
}

/** GitHub publishing account (`omg github status|login|logout`) used for publishing Skills and Plugins. */
function GitHubPublishing() {
  const [view, setView] = useState<GitHubView>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();

  const read = useCallback(() => {
    void engine.run("github_status", {}).then(
      (result) => setView(result.data as GitHubView),
      () => {},
    );
  }, []);

  useEffect(() => {
    read();
    addEventListener("focus", read);
    return () => removeEventListener("focus", read);
  }, [read]);

  // Poll while a device-code sign-in is pending.
  useEffect(() => {
    if (!view?.signIn) return;
    const timer = setInterval(read, 3000);
    return () => clearInterval(timer);
  }, [view?.signIn, read]);

  const startLogin = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = (await engine.run("github_login", { background: true })).data as GitHubView;
      setView(result);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = (await engine.run("github_logout", {})).data as GitHubView;
      setView(result);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  };

  const copyCode = async (code: string) => {
    if (await copyText(code)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <Group title={t("settings.account.github")}>
      <Row
        icon={<GitHubIcon />}
        title={view?.login ? `@${view.login}` : t("settings.account.githubNotSignedIn")}
        description={error ?? view?.problem ?? t("settings.account.githubHint")}
      >
        {view?.login ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void logout()}>
            {t("account.signOut")}
          </Button>
        ) : (
          <Button size="sm" variant="secondary" disabled={busy} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void startLogin()}>
            {t("settings.account.githubSignIn")}
          </Button>
        )}
      </Row>
      {view?.signIn ? (
        <div className="settings-github-code" role="status">
          <span>{t("settings.account.githubEnterCode")}</span>
          <code>{view.signIn.code}</code>
          <IconButton size="sm" label={copied ? t("common.copied") : t("common.copy")} onClick={() => void copyCode(view.signIn!.code)}>
            {copied ? <Check size="sm" /> : <Copy size="sm" />}
          </IconButton>
          <a className="ui-button ui-button-primary ui-button-sm" href={view.signIn.url} target="_blank" rel="noreferrer">
            {t("settings.account.githubOpenPage")}
            <ExternalLink size="xs" />
          </a>
        </div>
      ) : null}
    </Group>
  );
}

/** Who is signed in, their display name, sign-in methods, credits, daily quotas, and GitHub publishing account. */
export function Account() {
  const user = useUser();
  if (user === undefined) return <Loading />;
  const name = user ? (user.name ?? user.email ?? t("account.you")) : undefined;
  return (
    <>
      <section className="settings-account-head" aria-label={t("settings.nav.account")}>
        {user ? (
          <>
            <span className="settings-account-avatar">
              <Avatar name={name!} src={user.avatarUrl} size={56} />
            </span>
            <div className="settings-account-text">
              <AccountName key={user.id} name={name!} />
              {user.email && user.email !== name ? <span className="settings-account-detail">{user.email}</span> : null}
            </div>
            <Button variant="ghost" onClick={() => void signOut()}>
              {t("account.signOut")}
            </Button>
          </>
        ) : (
          <>
            <span className="settings-account-avatar" aria-hidden="true">
              <User size="lg" />
            </span>
            <div className="settings-account-text">
              <strong>{t("settings.signedOut")}</strong>
              <span className="settings-account-detail">{t("settings.signedOutHint")}</span>
            </div>
            <Button variant="primary" onClick={openSignIn}>
              {t("sidebar.signIn")}
            </Button>
          </>
        )}
      </section>
      {user ? (
        <Group>
          <Row title={t("settings.account.signInMethods")} description={t("settings.account.signInMethodsHint")}>
            <a className="ui-button ui-button-ghost ui-button-sm" href={SIGN_IN_METHODS_URL} target="_blank" rel="noreferrer">
              {t("settings.account.manage")}
              <ExternalLink size="xs" />
            </a>
          </Row>
        </Group>
      ) : null}
      {user ? <Credits key={user.id} /> : null}
      <GitHubPublishing />
    </>
  );
}
