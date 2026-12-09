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
export async function listenHttp(server: Server, host: string, port = 0): Promise<number> {
  if (BLOCKED.has(port)) throw new Error(`Browsers won't open port ${port}; choose another.`);
  for (let tries = 0; tries < 10; tries++) {
    const bound = await new Promise<number>((resolve, reject) => {
      server.once("error", reject).listen(port, host, () => {
        server.off("error", reject);
        resolve((server.address() as AddressInfo).port);
      });
    });
    if (!BLOCKED.has(bound)) return bound;
    await new Promise((closed) => server.close(closed));
  }
  throw new Error("No free port that browsers will open.");
}
