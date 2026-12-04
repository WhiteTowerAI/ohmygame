// The account, at the right of the top bar: who is signed in, or a way to sign in. The engine holds the
// sign-in (H7); this only asks it. On a paired phone only the emailed code works: a browser sign-in comes
// back to the computer's 127.0.0.1.
import { Avatar, Button, Input, Popover, PopoverContent, PopoverTrigger } from "@pawkit/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { engine, isLocal } from "../engine.ts";

interface User {
  id: string;
  email?: string;
  name?: string;
}

/** Signed in or not; undefined until the engine has said. */
let known: User | null | undefined;
const listeners = new Set<(user: User | null) => void>();

async function refresh(): Promise<void> {
  const data = (await engine.run("account_whoami", {}).catch(() => undefined))?.data as { signedIn: boolean; user?: User } | undefined;
  if (!data) return;
  known = data.user ?? null;
  for (const listener of listeners) listener(known);
}

export function useUser(): User | null | undefined {
  const [user, setUser] = useState(known);
  useEffect(() => {
    listeners.add(setUser);
    // Another component may have asked between this one's render and now.
    if (known === undefined) void refresh();
    else setUser(known);
    // Signed in or out from the command line meanwhile.
    addEventListener("focus", refresh);
    return () => {
      listeners.delete(setUser);
      removeEventListener("focus", refresh);
    };
  }, []);
  return user;
}

const message = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? "The engine can't be reached.";
export const flat = "w-72 border border-hairline shadow-none data-[state=open]:animate-none data-[state=closed]:animate-none";

export function Account() {
  const user = useUser();
  if (user === undefined) return null;
  return user ? <SignedIn user={user} /> : <SignIn />;
}

function SignedIn({ user }: { user: User }) {
  const [busy, setBusy] = useState(false);
  const name = user.name ?? user.email ?? "You";
  const signOut = async () => {
    setBusy(true);
    await engine.run("account_logout", {}).catch(() => {});
    await refresh();
    setBusy(false);
  };
  return (
    <Popover>
      <PopoverTrigger aria-label={`Account: ${name}`} className="rounded-full outline-offset-2">
        <Avatar name={name} size={28} />
      </PopoverTrigger>
      <PopoverContent align="end" className={flat}>
        <div className="truncate font-medium">{name}</div>
        {user.name && user.email && <div className="truncate text-[13px] text-fg-2">{user.email}</div>}
        <Button variant="secondary" size="sm" className="mt-3 w-full" loading={busy} onClick={signOut}>
          Sign out
        </Button>
      </PopoverContent>
    </Popover>
  );
}

function SignIn() {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost">Sign in</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className={flat}>
        {open && <SignInForm />}
      </PopoverContent>
    </Popover>
  );
}

export function SignInForm() {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string>();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const waiting = useRef<AbortController>(undefined);
  const job = useRef<string>(undefined);

  // Closing the popover stops waiting for the browser.
  useEffect(() => () => stopWaiting(), []);
  const stopWaiting = () => {
    waiting.current?.abort();
    waiting.current = undefined;
    if (job.current) void engine.cancel(job.current).catch(() => {});
    job.current = undefined;
  };

  const attempt = async (what: string, work: () => Promise<unknown>) => {
    setBusy(what);
    setFailed(undefined);
    try {
      await work();
    } catch (cause) {
      // Cancelled here: nothing went wrong.
      if (!(cause instanceof DOMException && cause.name === "AbortError") && (cause as { body?: { code?: string } }).body?.code !== "cancelled") setFailed(message(cause));
    }
    setBusy(undefined);
  };

  const withBrowser = (provider: "github" | "google") =>
    attempt(provider, async () => {
      waiting.current = new AbortController();
      // Answered at once with the running job, so it can be cancelled.
      await engine.run("account_login", { with: provider }, { wait: 0, signal: waiting.current.signal, onProgress: (running) => (job.current = running.id) });
      job.current = undefined;
      await refresh();
    });

  const sendCode = (event: FormEvent) => {
    event.preventDefault();
    const to = email.trim();
    void attempt("email", async () => {
      await engine.run("account_login", { with: to });
      setSentTo(to);
    });
  };

  const verify = (event: FormEvent) => {
    event.preventDefault();
    void attempt("code", async () => {
      await engine.run("account_login", { with: sentTo, code: code.trim() });
      await refresh();
    });
  };

  if (sentTo)
    return (
      <form onSubmit={verify}>
        <p className="text-[13px] text-fg-2">Enter the code sent to {sentTo}.</p>
        <Input aria-label="Code" value={code} onChange={(event) => setCode(event.target.value)} inputMode="numeric" autoComplete="one-time-code" autoFocus className="field mt-2 w-full text-center font-mono tracking-wider" />
        <Button type="submit" variant="primary" className="mt-2 w-full" loading={busy === "code"} disabled={code.trim().length < 4}>
          Sign in
        </Button>
        {failed && <p className="mt-2 text-[13px] text-danger">{failed}</p>}
        <button type="button" className="mt-2 text-[13px] text-fg-2 hover:text-fg" onClick={() => (setSentTo(undefined), setCode(""), setFailed(undefined))}>
          Use another email
        </button>
      </form>
    );

  return (
    <div>
      {isLocal() && (
        <>
          {busy === "github" || busy === "google" ? (
            <div className="text-[13px] text-fg-2">
              Finish signing in in the browser tab that opened.
              <Button variant="secondary" size="sm" className="mt-2 w-full" onClick={stopWaiting}>
                Cancel
              </Button>
            </div>
          ) : (
            <div className="grid gap-2">
              <Button variant="secondary" disabled={!!busy} onClick={() => void withBrowser("github")}>
                Continue with GitHub
              </Button>
              <Button variant="secondary" disabled={!!busy} onClick={() => void withBrowser("google")}>
                Continue with Google
              </Button>
            </div>
          )}
          <div className="my-3 h-px bg-hairline" />
        </>
      )}
      <form onSubmit={sendCode}>
        <Input aria-label="Email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" autoComplete="email" className="field w-full" />
        <Button type="submit" variant={isLocal() ? "secondary" : "primary"} className="mt-2 w-full" loading={busy === "email"} disabled={!email.includes("@") || !!busy}>
          Email me a code
        </Button>
      </form>
      {failed && <p className="mt-2 text-[13px] text-danger">{failed}</p>}
    </div>
  );
}
