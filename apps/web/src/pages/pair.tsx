// /pair#<code> from the QR code `omg device pair` shows, or /pair to type the code.
import { WEB_HEADER } from "@omg/protocol";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Spinner } from "../icons.ts";
import { t } from "../i18n.ts";
import { Button, Input } from "../ui/index.ts";
import { Gate, WithCommand } from "./parts.tsx";

type PairOutcome = { ok: true } | { ok: false; error: string };

// Deduplicate the initial hash-code redemption across React StrictMode double-effects: the first mount clears
// location.hash and redeems the one-time code, so a second effect run must share the same promise.
let initialPair: { code: string; promise: Promise<PairOutcome> } | undefined;

function readHashCode(): string {
  const raw = location.hash.slice(1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function postPair(given: string): Promise<PairOutcome> {
  try {
    const response = await fetch("/v1/pair", {
      method: "POST",
      headers: { "content-type": "application/json", [WEB_HEADER]: "1" },
      body: JSON.stringify({ code: given }),
    });
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    return { ok: false, error: body.error?.message ?? t("gate.couldNotPair") };
  } catch {
    return { ok: false, error: t("gate.unreachable") };
  }
}

function redeemInitial(given: string): Promise<PairOutcome> {
  if (initialPair && initialPair.code === given) return initialPair.promise;
  const promise = (async (): Promise<PairOutcome> => {
    const outcome = await postPair(given);
    if (outcome.ok) return outcome;
    // If the code was already redeemed (e.g. a StrictMode remount or bookmark while paired), check the device cookie.
    const probe = await fetch("/v1/catalog").catch(() => undefined);
    if (probe?.ok) return { ok: true };
    return outcome;
  })().then((outcome) => {
    if (!outcome.ok && initialPair?.promise === promise) initialPair = undefined;
    return outcome;
  });
  initialPair = { code: given, promise };
  return promise;
}

export function Pair({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState(readHashCode);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  const pair = async (given: string) => {
    if (busy) return;
    setBusy(true);
    setFailed(undefined);
    const outcome = await postPair(given);
    if (outcome.ok) return doneRef.current();
    setFailed(outcome.error);
    setBusy(false);
  };

  useEffect(() => {
    // The code is used once; keep it out of the history.
    history.replaceState(null, "", "/pair");
    if (!code) return;
    let cancelled = false;
    setBusy(true);
    setFailed(undefined);
    void redeemInitial(code).then((outcome) => {
      if (cancelled) return;
      if (outcome.ok) return doneRef.current();
      setFailed(outcome.error);
      setBusy(false);
    });
    return () => {
      cancelled = true;
    };
    // Only for the code the page opened with.
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void pair(code);
  };

  return (
    <Gate
      title={t("gate.pairTitle")}
      description={<WithCommand text="gate.pairHint" command="omg device pair" />}
      action={
        <form onSubmit={submit} className="pair-form">
          <div className="pair-row">
            <Input
              aria-label={t("gate.code")}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder="ABCD-EFGH"
              autoCapitalize="characters"
              autoComplete="one-time-code"
              className="pair-code"
            />
            <Button type="submit" variant="primary" disabled={busy || !code.trim()} icon={busy ? <Spinner size="md" aria-hidden="true" /> : undefined}>
              {t("gate.pair")}
            </Button>
          </div>
          {failed && (
            <p className="pair-error" role="alert">
              {failed}
            </p>
          )}
        </form>
      }
    />
  );
}
