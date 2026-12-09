// Settings › Account: who is signed in, their credits and what they shared.

import { useCallback, useEffect, useState } from "react";
import { ago, engine } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { language, t } from "../i18n.ts";
import { Copy, User } from "../icons.ts";
import { pathName } from "../paths.ts";
import { Avatar, Button, IconButton, useConfirm, useToast } from "../ui/index.ts";
import { openSignIn, signOut, useUser } from "./account.tsx";
import { TokenUsage } from "./usage.tsx";
import { failure, Group, Row } from "./settings.tsx";

interface Share {
  id: string;
  title: string;
  url: string;
  listed: boolean;
  updatedAt: string;
  /** The project here it came from. */
  project?: string;
}

/** `omg account usage`: the cloud's `/api/usage`, in dollars. */
export interface Usage {
  summary: { total_spend: number; available_balance: number; total_requests: number };
  logs: { id: number | string; created_at: string; model: string; prompt_tokens: number; completion_tokens: number; amount: number }[];
  topUp: string;
}

/** Dollars as people read them: cents, and a little more for the small amounts one request costs. */
export const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

/** The account's credits: what's left, what the last 30 days spent, the latest requests; adding more is on the web. */
function Credits() {
  const [usage, setUsage] = useState<Usage>();
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    let live = true;
    engine.run("account_usage", {}).then(
      (result) => live && setUsage(result.data as Usage),
      (cause: unknown) => live && setFailed(failure(cause)),
    );
    return () => {
      live = false;
    };
  }, []);
  const count = usage?.summary.total_requests ?? 0;
  const tokens = (value: number) => value.toLocaleString(language());
  return (
    <Group
      title={t("settings.credits")}
      actions={
        <a className="ui-button ui-button-secondary ui-button-sm" href={usage?.topUp ?? "https://account.ohmygame.ai"} target="_blank" rel="noreferrer">
          {t("settings.addCredits")}
        </a>
      }
    >
      {failed ? <Row title={t("settings.creditsFailed")} description={failed} /> : null}
      {usage ? (
        <>
          <Row title={t("settings.balance")}>
            <span className="settings-credits-amount is-balance">{money(usage.summary.available_balance)}</span>
          </Row>
          <Row title={t("settings.spent")} description={count === 1 ? t("settings.oneRequest") : t("settings.requests", { count })}>
            <span className="settings-credits-amount">{money(usage.summary.total_spend)}</span>
          </Row>
          {usage.logs.slice(0, 5).map((log) => (
            <Row key={log.id} title={log.model} description={[ago(log.created_at), t("settings.tokensInOut", { input: tokens(log.prompt_tokens), output: tokens(log.completion_tokens) })].join(" · ")}>
              <span className="settings-credits-amount">{money(log.amount)}</span>
            </Row>
          ))}
        </>
      ) : null}
    </Group>
  );
}

/** Who is signed in, their credits, and the games they've shared, as OhMyGame's account page lists them. */
export function Account() {
  const user = useUser();
  const [shares, setShares] = useState<Share[]>();
  const [failed, setFailed] = useState<string>();
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const load = useCallback(async () => {
    try {
      setShares(((await engine.run("shares", {})).data as { shares: Share[] }).shares);
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  useEffect(() => {
    if (user) void load();
    else setShares(undefined);
  }, [user, load]);
  if (user === undefined) return null;
  const takeDown = async (share: Share) => {
    if (!(await confirm({ title: t("settings.takeDownTitle", { title: share.title }), description: t("settings.takeDownDescription"), confirmLabel: t("settings.takeDown"), danger: true }))) return;
    try {
      await engine.run("unshare", { game: share.id }, { yes: true });
      await load();
    } catch (cause) {
      toast({ title: t("settings.takeDownFailed"), description: failure(cause), tone: "danger" });
    }
  };
  const copy = async (share: Share) => {
    if (await copyText(share.url)) toast({ title: t("settings.linkCopied") });
    else toast({ title: t("common.copyFailed"), description: share.url, tone: "danger" });
  };
  // The project it came from, unless that's just the title again.
  const where = (share: Share) => {
    if (!share.project) return [t("settings.notHere")];
    const folder = pathName(share.project);
    return folder === share.title ? [] : [folder];
  };
  const name = user ? (user.name ?? user.email ?? t("account.you")) : undefined;
  return (
    <>
      <section className="settings-account-head" aria-label={t("settings.nav.account")}>
        {user ? (
          <>
            <span className="settings-account-avatar">
              <Avatar name={name!} size={56} />
            </span>
            <div className="settings-account-text">
              <strong>{name}</strong>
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
      {user ? <Credits /> : null}
      {user ? (
        <Group title={t("settings.shared")} description={t("settings.sharedHint")}>
          {failed ? <Row title={t("settings.sharesFailed")} description={failed} /> : null}
          {shares && !shares.length && !failed ? <Row title={t("settings.noShares")} description={t("settings.noSharesHint")} /> : null}
          {shares?.map((share) => (
            <Row
              key={share.id}
              title={
                <a className="settings-share-link" href={share.url} target="_blank" rel="noreferrer">
                  {share.title}
                </a>
              }
              description={[share.listed ? t("settings.listed") : t("settings.unlisted"), ...where(share), ago(share.updatedAt)].join(" · ")}
            >
              <IconButton size="sm" label={t("settings.copyLink", { title: share.title })} onClick={() => void copy(share)}>
                <Copy size="sm" />
              </IconButton>
              <Button size="sm" variant="ghost" onClick={() => void takeDown(share)}>
                {t("settings.takeDown")}
              </Button>
            </Row>
          ))}
        </Group>
      ) : null}
      <TokenUsage />
      {confirmDialog}
    </>
  );
}
