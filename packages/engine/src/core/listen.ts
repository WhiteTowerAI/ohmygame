// Ports the engine serves pages on. Browsers refuse a few ports outright (the Fetch standard's "bad ports"), and Node's
// fetch too. A Windows machine whose dynamic port range starts low (1024, as some software sets it) can hand out one
// of them for port 0, and a port remembered from such a run would fail every start after.
import type { AddressInfo, Server } from "node:net";

// https://fetch.spec.whatwg.org/#port-blocking
const BLOCKED = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427,
  465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6679, 6697, 10080,
]);

/** A remembered port, or 0 (any) when browsers won't open it. */
export const rememberedHttpPort = (port?: number): number => (port && !BLOCKED.has(port) ? port : 0);

/** Listens on `port` (0: any free one browsers will open) and gives the port. */
export async function listenHttp(server: Server, host: string, port = 0, onError?: (cause: Error) => void): Promise<number> {
  if (BLOCKED.has(port)) throw new Error(`Browsers won't open port ${port}; choose another.`);
  for (let tries = 0; tries < 10; tries++) {
    const bound = await new Promise<number>((resolve, reject) => {
      server.once("error", reject).listen(port, host, () => {
        server.off("error", reject);
        resolve((server.address() as AddressInfo).port);
      });
    });
    if (!BLOCKED.has(bound)) {
      // Keep an error listener once bound so post-listen socket/network errors never become uncaughtExceptions.
      if (onError) server.on("error", onError);
      else if (server.listenerCount("error") === 0) server.on("error", () => {});
      return bound;
    }
    await new Promise((closed) => server.close(closed));
  }
  throw new Error("No free port that browsers will open.");
}

/** The engine's port in the usual home (~/.ohmygame) the first time it starts, when that's free. */
export const DEFAULT_PORT = 4399;

/**
 * Listens on the port `remembered` names or, the first time, on `first` (any free one when that's taken), and says
 * whether to remember it. The page keeps its choices for its address, so the port should stay: one taken only for
 * this run (the remembered one is in use) isn't remembered, and the next start tries the remembered one again.
 */
export async function listenSteadily(server: Server, host: string, remembered?: number, first = 0, onError?: (cause: Error) => void): Promise<{ port: number; keep: boolean }> {
  const known = rememberedHttpPort(remembered);
  const wanted = known || rememberedHttpPort(first);
  try {
    return { port: await listenHttp(server, host, wanted, onError), keep: true };
  } catch (cause) {
    if (!wanted || !["EADDRINUSE", "EACCES"].includes((cause as NodeJS.ErrnoException).code ?? "")) throw cause;
    return { port: await listenHttp(server, host, 0, onError), keep: !known };
  }
}
