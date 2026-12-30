// /login#<code>: trade the one-time code for the session cookie, then drop it from the address (?then= stays, app.tsx).
import { WEB_HEADER } from "@omg/protocol";
import { useEffect, useRef, useState } from "react";
import { trackedFetch } from "../engine.ts";
import { t } from "../i18n.ts";
import { Gate, WithCommand } from "./parts.tsx";

type Outcome = "ok" | "expired" | "stopped";

// Deduplicate the single in-flight sign-in across startup preflight and React StrictMode remounts: the first call clears
// location.hash, so sharing the promise avoids POSTing an empty code or repeating the probe once settled.
let inFlight: Promise<Outcome> | undefined;

export async function redeemLogin(code: string, fetcher: typeof fetch = trackedFetch): Promise<Outcome> {
  try {
    if (code) {
      const response = await fetcher("/v1/login", { method: "POST", headers: { "content-type": "application/json", [WEB_HEADER]: "1" }, body: JSON.stringify({ code }) });
      if (response.ok) return "ok";
      if (response.status >= 500) return "stopped";
    }
    // If the link was already redeemed or bookmarked while this browser still holds a valid session cookie, proceed.
    const probe = await fetcher("/v1/catalog");
    if (probe.ok) return "ok";
    return probe.status >= 500 ? "stopped" : "expired";
  } catch {
    return "stopped";
  }
}

export function preflightLogin(): Promise<Outcome> {
  if (inFlight) return inFlight;
  const code = location.hash.slice(1);
  if (code) history.replaceState(null, "", `/login${location.search}`);
  inFlight = redeemLogin(code);
  return inFlight;
}

export function Login({ onDone }: { onDone: () => void }) {
  const [failed, setFailed] = useState<"expired" | "stopped">();
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    let cancelled = false;
    const active = preflightLogin();
    void active.then((outcome) => {
      if (cancelled) return;
      if (inFlight === active) inFlight = undefined;
      if (outcome === "ok") doneRef.current();
      else setFailed(outcome);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!failed) return null;
  return (
    <Gate
      title={t(failed === "stopped" ? "engine.disconnected" : "gate.linkExpired")}
      description={<WithCommand text={failed === "stopped" ? "gate.engineStopped" : "gate.linkExpiredHint"} command="omg open" />}
    />
  );
}
