// Settings › Account: who is signed in and their credits.

import { useEffect, useState } from "react";
import { ago, engine } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { User } from "../icons.ts";
import { Avatar, Button } from "../ui/index.ts";
import { openSignIn, signOut, useUser } from "./account.tsx";
import { failure, Group, Row } from "./settings.tsx";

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

/** Who is signed in and their credits, as OhMyGame's account page; what they shared is on their community page. */
export function Account() {
  const user = useUser();
  if (user === undefined) return null;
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
    </>
  );
}
