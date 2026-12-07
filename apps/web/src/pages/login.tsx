// /login#<code>: trade the one-time code for the session cookie, then drop it from the address (?then= stays, app.tsx).
import { useEffect, useState } from "react";
import { t } from "../i18n.ts";
import { Gate, WithCommand } from "./parts.tsx";

export function Login({ onDone }: { onDone: () => void }) {
  const [failed, setFailed] = useState<string | "stopped">();

  useEffect(() => {
    const code = location.hash.slice(1);
    history.replaceState(null, "", `/login${location.search}`);
    fetch("/v1/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) })
      .then(async (response) => {
        if (response.ok) return onDone();
        const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
        setFailed(body.error?.message ?? t("gate.couldNotSignIn"));
      })
      .catch(() => setFailed("stopped"));
  }, [onDone]);

  if (!failed) return null;
  return <Gate title={t("gate.linkExpired")} description={failed === "stopped" ? <WithCommand text="gate.engineStopped" command="omg open" /> : failed} />;
}
