import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

// Addresses on this computer or a private network, which a plugin may reach
// only at a host it declares. 198.18.0.0/15 stays out: proxy tools in fake-IP
// mode answer every name with an address there.
const LOCAL = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const)
  LOCAL.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const)
  LOCAL.addSubnet(address, prefix, "ipv6");

/** A host name's addresses. */
export type ResolveHost = (hostname: string) => Promise<string[]>;

export const resolveHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((answer) => answer.address);

/**
 * Why a URL's host isn't on the public internet, or undefined when it is:
 * every address it has must be public. The name is looked up again when the
 * request connects, so this keeps plain mistakes and ordinary local services
 * out rather than a name that changes its answer in between.
 */
export async function publicHostProblem(hostname: string, resolve: ResolveHost = resolveHost): Promise<string | undefined> {
  const host = hostname.replace(/^\[(.*)\]$/, "$1");
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
  if (!addresses.length) return "could not be found";
  return addresses.some((address) => LOCAL.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"))
    ? "is on this computer or a private network"
    : undefined;
}
