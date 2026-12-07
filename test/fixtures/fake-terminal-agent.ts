// Claude Code or Codex as `omg claude` and `omg codex` start it in a terminal: writes its arguments and the
// environment that points it at a model API to FAKE_AGENT_OUT, asks that API once (as Codex, when the arguments add a
// model provider: Responses at its base_url with its env_key; else as Claude Code: Messages at ANTHROPIC_BASE_URL),
// prints the answer and exits 3.
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
// The engine's own checks run the same program (its version, whether it's signed in): they mustn't overwrite the
// record of the run being tested. They fail, as they did before.
if (args[0] === "--version" || args[0] === "auth" || args[0] === "login") process.exit(1);
const API_ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "OMG_GATEWAY_KEY"];
writeFileSync(process.env.FAKE_AGENT_OUT!, JSON.stringify({ args, env: Object.fromEntries(API_ENV.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))) }));

let answer: Response;
// Codex when the arguments add a model provider; Claude Code otherwise.
if (!args.some((arg) => arg.startsWith("model_providers."))) {
  answer = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL, max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
  });
} else {
  const settings = new Map(args.flatMap((arg, index) => (args[index - 1] === "-c" ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] as const] : [])));
  const provider = settings.get("model_providers.ohmygame") ?? "";
  const base = /base_url = "([^"]+)"/.exec(provider)?.[1];
  const key = process.env[/env_key = "([^"]+)"/.exec(provider)?.[1] ?? ""];
  answer = await fetch(`${base}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: JSON.parse(settings.get("model") ?? '""'), input: "hi" }),
  });
}
console.log(`${answer.status} ${JSON.stringify(await answer.json())}`);
process.exit(3);
