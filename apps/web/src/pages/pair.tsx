// /pair#<code> from the QR code `omg device pair` shows, or /pair to type the code.
import { type FormEvent, useEffect, useState } from "react";
import { Spinner } from "../icons.ts";
import { t } from "../i18n.ts";
import { Button, Input } from "../ui/index.ts";
import { Gate, WithCommand } from "./parts.tsx";

export function Pair({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState(() => decodeURIComponent(location.hash.slice(1)));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const pair = async (given: string) => {
    setBusy(true);
    setFailed(undefined);
    try {
      const response = await fetch("/v1/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: given }) });
      if (response.ok) return onDone();
      const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
      setFailed(body.error?.message ?? t("gate.couldNotPair"));
    } catch {
      setFailed(t("gate.unreachable"));
    }
    setBusy(false);
  };

  useEffect(() => {
    // The code is used once; keep it out of the history.
    history.replaceState(null, "", "/pair");
    if (code) void pair(code);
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
