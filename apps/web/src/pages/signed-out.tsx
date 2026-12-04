import { isLocal } from "../engine.ts";

export function SignedOut() {
  const command = (text: string) => <code className="rounded-sm bg-fill px-1.5 py-0.5 font-mono text-[12.5px]">{text}</code>;
  return (
    <main className="mx-auto max-w-sm px-6 py-32 text-center">
      {isLocal() ? (
        <>
          <h1 className="text-[15px] font-medium">Open OhMyGame from your terminal</h1>
          <p className="mt-1 text-[13px] text-fg-2">Run {command("omg open")} to sign in this browser.</p>
        </>
      ) : (
        <>
          <h1 className="text-[15px] font-medium">This device isn't paired</h1>
          <p className="mt-1 text-[13px] text-fg-2">Run {command("omg pair")} on your computer and scan the code.</p>
        </>
      )}
    </main>
  );
}
