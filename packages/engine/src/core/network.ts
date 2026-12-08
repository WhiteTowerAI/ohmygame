// The network proxy (`omg config set network.proxy http://host:port`), for people whose network reaches the
// internet only through one. The engine's own requests out (generation plugins, the cloud, sign-in, updates,
// example downloads, plugin downloads) go through `netFetch`; what it starts (agents, plugins' programs, a game's
// build) gets HTTP(S)_PROXY in its environment, with NO_PROXY keeping this computer's addresses direct.
// Requests to this computer never go through it: the web page, a game's preview.
// undici's ProxyAgent, given to Node's own fetch (undici 7 as well). Taken from its files rather than its index, which
// captures its own path (a path of the build machine in the package's bundle), so its index's one piece of setup is
// done here: dispatchers get `connect` (the CONNECT a tunnel to an https host starts with) and the rest of its API.
import { Type } from "typebox";
import type { ProxyAgent as Agent } from "undici";
// @ts-expect-error undici has no types for its lib/ files
import api from "undici/lib/api/index.js";
// @ts-expect-error
import Dispatcher from "undici/lib/dispatcher/dispatcher.js";
// @ts-expect-error
import proxyAgent from "undici/lib/dispatcher/proxy-agent.js";

import { defineEntry, type Entry } from "./entry.ts";
import { execProgram } from "./process.ts";

Object.assign((Dispatcher as { prototype: object }).prototype, api);
const ProxyAgent = proxyAgent as typeof Agent;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const NO_PROXY = "localhost,127.0.0.1,::1";
const VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"] as const;

let proxy: string | undefined;
let agent: Agent | undefined;
// What the engine was started with, put back when the setting is cleared.
const started: Partial<Record<(typeof VARIABLES)[number], string>> = Object.fromEntries(VARIABLES.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]!]));

/** Why `value` can't be a proxy, or undefined when it can: http(s)://[user:password@]host[:port]. */
export function proxyProblem(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${value} isn't an address; a proxy looks like http://127.0.0.1:7890`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `A proxy starts with http:// or https:// (SOCKS isn't supported); got ${url.protocol}`;
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return "A proxy is only an address and a port, with no path";
  return undefined;
}

/** The proxy the engine's requests go through now, if any. */
export const proxyInUse = (): string | undefined => proxy;

/** The address with its password hidden, for output. */
export function shownProxy(value: string): string {
  try {
    const url = new URL(value);
    if (url.password) url.password = "***";
    return url.href.replace(/\/$/, "");
  } catch {
    return value;
  }
}

/** Uses `value` from now on (undefined: none), for the engine's requests and the programs it starts. */
export function useProxy(value: string | undefined): void {
  if (value === proxy) return;
  void agent?.close().catch(() => {});
  agent = undefined;
  proxy = value || undefined;
  for (const name of VARIABLES) {
    const earlier = started[name];
    if (earlier === undefined) delete process.env[name];
    else process.env[name] = earlier;
  }
  if (!proxy) return;
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] as const) process.env[name] = proxy;
  const others = (started.NO_PROXY ?? started.no_proxy ?? "").split(",").map((host) => host.trim()).filter(Boolean);
  process.env.NO_PROXY = process.env.no_proxy = [...new Set([...NO_PROXY.split(","), ...others])].join(",");
}

/** `fetch`, through the proxy when one is set and the address isn't this computer. */
export const netFetch: typeof fetch = (input, init) => {
  if (!proxy) return fetch(input, init);
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (LOOPBACK.has(url.hostname)) return fetch(input, init);
  // Bun's fetch takes the proxy itself (the engine runs on Bun in development); Node's is undici, given an agent.
  if (process.versions.bun) return fetch(input, { ...init, proxy } as RequestInit);
  // Plain http is forwarded as most proxies expect; https goes through a tunnel (CONNECT).
  agent ??= new ProxyAgent({ uri: proxy, proxyTunnel: false });
  return fetch(input, { ...init, dispatcher: agent } as RequestInit);
};

/** Where `omg network check` knocks: a model provider's API, which answers anyone (401 without a key). */
const CHECK_URL = "https://api.openai.com/v1/models";

/**
 * The proxy this computer's own settings name, as an address the setting takes: macOS's network settings (`scutil
 * --proxy`), Windows' Internet settings, else what the engine was started with (HTTPS_PROXY). Undefined when none,
 * or one with a password, which isn't shown.
 */
async function systemProxy(): Promise<string | undefined> {
  let found: string | undefined;
  if (process.platform === "darwin") {
    const text = (await execProgram("scutil", ["--proxy"], { timeout: 3000 }).catch(() => undefined))?.stdout ?? "";
    const field = (name: string) => text.match(new RegExp(`\\b${name} : (\\S+)`))?.[1];
    const kind = ["HTTPS", "HTTP"].find((each) => field(`${each}Enable`) === "1" && field(`${each}Proxy`));
    if (kind) found = `http://${field(`${kind}Proxy`)}:${field(`${kind}Port`) ?? 80}`;
  } else if (process.platform === "win32") {
    const text = (await execProgram("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"], { timeout: 3000 }).catch(() => undefined))?.stdout ?? "";
    const server = /ProxyEnable\s+REG_DWORD\s+0x1\b/.test(text) ? text.match(/ProxyServer\s+REG_SZ\s+(\S+)/)?.[1] : undefined;
    // One address for all, or one per protocol: "http=host:port;https=host:port".
    const parts = new Map(server?.split(";").map((part): [string, string] => (part.includes("=") ? (part.split("=", 2) as [string, string]) : ["", part])));
    const address = parts.get("https") ?? parts.get("http") ?? parts.get("");
    if (address) found = /^\w+:\/\//.test(address) ? address : `http://${address}`;
  }
  found ??= started.HTTPS_PROXY ?? started.https_proxy ?? started.HTTP_PROXY ?? started.http_proxy;
  return found && !proxyProblem(found) && !new URL(found).password ? found.replace(/\/$/, "") : undefined;
}

/** `omg network check`: whether the engine reaches the internet as it is set, and the system's proxy to try. */
export function networkEntries(): Entry[] {
  return [
    defineEntry({
      name: "network_check",
      command: ["network", "check"],
      summary: "Check that OhMyGame reaches the internet, through the proxy when one is set",
      description: "Asks an address (api.openai.com unless given) for an answer, any answer, through the network.proxy setting and says how long it took; also says this computer's own proxy (its network settings) when the setting doesn't use it.",
      risk: "read",
      scope: "global",
      positional: ["url"],
      // No account in the address: the input is recorded with the job and the answer printed. A backslash is a slash
      // to the URL parser, and it drops tabs and line breaks, so neither may hide one.
      input: Type.Object({ url: Type.Optional(Type.String({ pattern: "^https?://[^/?#@\\\\\\s]+(?:[/?#]\\S*)?$", description: "The address to try, such as a custom provider's, without an account in it; default https://api.openai.com/v1/models" })) }),
      async run(input) {
        const url = new URL(input.url ?? CHECK_URL);
        const start = Date.now();
        let error: string | undefined;
        try {
          const response = await netFetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
          await response.body?.cancel();
        } catch (cause) {
          const reason = (cause as { cause?: { message?: string } }).cause?.message ?? (cause instanceof Error ? cause.message : String(cause));
          // The proxy's password, should an error quote its address.
          const password = proxy && new URL(proxy).password;
          error = (cause as Error).name === "TimeoutError" ? "no answer in 10 s" : password ? reason.replaceAll(password, "***").replaceAll(decodeURIComponent(password), "***") : reason;
        }
        const ms = Date.now() - start;
        const system = await systemProxy();
        const offered = system && system !== proxy ? system : undefined;
        const how = proxy ? `through ${shownProxy(proxy)}` : "directly";
        const lines = [error ? `Couldn't reach ${url.host} ${how}: ${error}.` : `Reached ${url.host} ${how} in ${ms} ms.`, ...(offered ? [`This computer's proxy is ${offered}: omg config set network.proxy ${offered}`] : [])];
        return { text: lines.join("\n"), data: { host: url.host, reachable: !error, ms, ...(error ? { error } : {}), ...(proxy ? { proxy: shownProxy(proxy) } : {}), ...(offered ? { system: offered } : {}) } };
      },
    }),
  ];
}
