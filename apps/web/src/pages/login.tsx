// /login#<code>: trade the one-time code for the session cookie, then drop it from the address (?then= stays, app.tsx).
import { WEB_HEADER } from "@omg/protocol";
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n.ts";
import { Gate, WithCommand } from "./parts.tsx";

type Outcome = "ok" | "expired" | "stopped";

// Deduplicate the single in-flight sign-in across React StrictMode remounts: the first mount clears location.hash, so
// a second mount without sharing the promise would POST an empty code and race ahead with a false "expired" error.
let inFlight: Promise<Outcome> | undefined;

function redeemOnce(): Promise<Outcome> {
  if (inFlight) return inFlight;
  const code = location.hash.slice(1);
  history.replaceState(null, "", `/login${location.search}`);
  const run = (async (): Promise<Outcome> => {
    try {
      if (code) {
        const response = await fetch("/v1/login", { method: "POST", headers: { "content-type": "application/json", [WEB_HEADER]: "1" }, body: JSON.stringify({ code }) });
        if (response.ok) return "ok";
      }
      // If the link was already redeemed or bookmarked while this browser still holds a valid session cookie, proceed.
      const probe = await fetch("/v1/catalog");
      return probe.ok ? "ok" : "expired";
    } catch {
      return "stopped";
    } finally {
      inFlight = undefined;
    }
  })();
  inFlight = run;
  return run;
}

export function Login({ onDone }: { onDone: () => void }) {
  const [failed, setFailed] = useState<"expired" | "stopped">();
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    let cancelled = false;
    void redeemOnce().then((outcome) => {
      if (cancelled) return;
      if (outcome === "ok") doneRef.current();
      else setFailed(outcome);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!failed) return null;
  return <Gate title={t("gate.linkExpired")} description={<WithCommand text={failed === "stopped" ? "gate.engineStopped" : "gate.linkExpiredHint"} command="omg open" />} />;
}
