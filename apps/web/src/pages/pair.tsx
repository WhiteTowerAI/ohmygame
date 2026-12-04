// /pair#<code> from the QR code `omg pair` shows, or /pair to type the code.
import { type FormEvent, useEffect, useState } from "react";
import { Spinner } from "../icons.ts";
import { Button, Input } from "../ui/index.ts";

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
      setFailed(body.error?.message ?? "Could not pair.");
    } catch {
      setFailed("The computer can't be reached. Is OhMyGame still running there?");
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
    <main className="mx-auto max-w-sm px-6 py-32 text-center">
      <h1 className="text-[15px] font-medium">Pair this device</h1>
      <p className="mt-1 mb-4 text-[13px] text-fg-2">
        Type the code <code className="rounded-[5px] bg-fill px-1.5 py-0.5 font-mono text-[12.5px]">omg pair</code> shows on your computer.
      </p>
      <form onSubmit={submit} className="flex gap-2">
        <Input
          aria-label="Code"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="ABCD-EFGH"
          autoCapitalize="characters"
          autoComplete="one-time-code"
          className="flex-1"
        />
        <Button type="submit" variant="primary" disabled={busy || !code.trim()} icon={busy ? <Spinner size="md" aria-hidden="true" /> : undefined}>
          Pair
        </Button>
      </form>
      {failed && <p className="mt-3 text-[13px] text-danger">{failed}</p>}
    </main>
  );
}
