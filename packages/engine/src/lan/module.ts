// Phones on the same network: `omg device pair` shows a code, a phone that opens it
// becomes a paired device with its own cookie, and the engine listens on the
// local network only while a device is paired.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import os from "node:os";
import path from "node:path";
import qrcode from "qrcode-generator";
import { Type } from "typebox";
import type { DevicesChangedEvent } from "@omg/protocol";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { listenHttp, rememberedHttpPort } from "../core/listen.ts";
import { parseIpv4Octets } from "../core/network.ts";
import { readStored, replaceFile } from "../core/stored.ts";
import { browserMayAsk, formatCookie, homeCookie, readCookie } from "../core/web.ts";

export const DEVICE_COOKIE = "omg_device";
// 400 days, the most browsers keep a cookie.
const DEVICE_COOKIE_MAX_AGE = 34_560_000;
const FILE = "devices.json";
const CODE_TTL_MS = 5 * 60_000;
/** Wrong codes in a row before every open code is dropped. */
const MAX_WRONG_CODES = 5;
const SEEN_EVERY_MS = 60_000;
/** Easy to read out and type: no 0/O, 1/I/L. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export interface Device {
  id: string;
  name: string;
  pairedAt: string;
  lastSeenAt: string;
}

interface DeviceRecord extends Device {
  /** SHA-256 of the cookie; the cookie itself is only on the device. */
  tokenHash: string;
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** The paired devices, in <home>/devices.json, and the port phones know the engine by. */
export class Devices {
  readonly #file: string;
  readonly cookieName: string;
  readonly #temporary: boolean;
  #records: DeviceRecord[] = [];
  #port: number | undefined;
  /** There, but not a version this engine reads: never written over. */
  readonly unreadable: boolean = false;
  #writing: Promise<void> = Promise.resolve();
  readonly #revokeListeners = new Set<() => void>();

  constructor(home: string) {
    const cookie = homeCookie(DEVICE_COOKIE, home);
    this.cookieName = cookie.name;
    this.#temporary = cookie.temporary;
    this.#file = path.join(home, FILE);
    const stored = readStored(this.#file, undefined as { port?: number; devices: DeviceRecord[] } | undefined, (document) =>
      document.version === 1 && Array.isArray(document.devices) ? (document as { port?: number; devices: DeviceRecord[] }) : undefined);
    this.unreadable = Boolean(stored.unreadable);
    this.#records = stored.value?.devices ?? [];
    this.#port = stored.value?.port;
  }

  list(): Device[] {
    return this.#records.map(({ tokenHash: _hash, ...device }) => device);
  }

  get port(): number | undefined {
    return this.#port;
  }

  set port(port: number) {
    if (port === this.#port) return;
    this.#port = port;
    void this.#save();
  }

  add(userAgent: string | undefined): { device: Device; token: string } {
    if (this.unreadable) throw new EngineError("conflict", `${this.#file} is from another version; pairing would lose it.`);
    const token = randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    const taken = new Set(this.#records.map((record) => record.name));
    const base = deviceName(userAgent);
    let name = base;
    for (let number = 2; taken.has(name); number++) name = `${base} ${number}`;
    const record: DeviceRecord = { id: randomUUID().slice(0, 8), name, tokenHash: hash(token), pairedAt: now, lastSeenAt: now };
    this.#records.push(record);
    void this.#save();
    const { tokenHash: _hash, ...device } = record;
    return { device, token };
  }

  /** Formats this home's Set-Cookie header for a paired device. */
  cookie(token: string): string {
    return formatCookie(this.cookieName, token, this.#temporary ? undefined : DEVICE_COOKIE_MAX_AGE);
  }

  /** The device this cookie belongs to; notes that it was seen. */
  find(token: string): Device | undefined {
    const tokenHash = hash(token);
    const record = this.#records.find((candidate) => candidate.tokenHash === tokenHash);
    if (!record) return undefined;
    if (Date.now() - Date.parse(record.lastSeenAt) > SEEN_EVERY_MS) {
      record.lastSeenAt = new Date().toISOString();
      void this.#save();
    }
    return record;
  }

  /** Forgets a device by id or name; its cookie stops working at once. */
  revoke(key: string): Device | undefined {
    const wanted = key.trim().toLowerCase();
    const index = this.#records.findIndex((record) => record.id === wanted || record.name.toLowerCase() === wanted);
    if (index < 0) return undefined;
    const [record] = this.#records.splice(index, 1);
    void this.#save();
    for (const listener of this.#revokeListeners) listener();
    const { tokenHash: _hash, ...device } = record!;
    return device;
  }

  /** Called whenever a paired device is revoked, so live streams can drop it immediately. */
  onRevoke(listener: () => void): () => void {
    this.#revokeListeners.add(listener);
    return () => this.#revokeListeners.delete(listener);
  }

  /** Resolves when what was changed is on disk. */
  flush(): Promise<void> {
    return this.#writing;
  }

  #save(): Promise<void> {
    if (this.unreadable) return Promise.resolve();
    const text = `${JSON.stringify({ version: 1, ...(this.#port ? { port: this.#port } : {}), devices: this.#records }, null, 2)}\n`;
    this.#writing = this.#writing
      .then(async () => {
        await mkdir(path.dirname(this.#file), { recursive: true });
        const temporary = `${this.#file}.${process.pid}.tmp`;
        await writeFile(temporary, text, { mode: 0o600 });
        await replaceFile(temporary, this.#file);
      })
      .catch(() => {});
    return this.#writing;
  }
}

function deviceName(userAgent = ""): string {
  if (/iPhone/.test(userAgent)) return "iPhone";
  if (/iPad/.test(userAgent)) return "iPad";
  if (/Android/.test(userAgent)) return /Mobile/.test(userAgent) ? "Android phone" : "Android tablet";
  if (/Macintosh/.test(userAgent)) return "Mac";
  if (/Windows/.test(userAgent)) return "Windows PC";
  if (/Linux/.test(userAgent)) return "Linux computer";
  return "Device";
}

/** Short one-time codes; a few wrong guesses in a row drop them all. */
export class PairCodes {
  readonly #codes = new Map<string, number>();
  readonly #ttlMs: number;
  #wrong = 0;

  constructor(ttlMs = CODE_TTL_MS) {
    this.#ttlMs = ttlMs;
  }

  prune(now = Date.now()): void {
    for (const [known, expires] of this.#codes) if (expires < now) this.#codes.delete(known);
  }

  /** Timestamp when the last open code expires, or undefined when none are active. */
  nextExpiry(now = Date.now()): number | undefined {
    this.prune(now);
    let latest: number | undefined;
    for (const expires of this.#codes.values()) if (latest === undefined || expires > latest) latest = expires;
    return latest;
  }

  create(): { code: string; expiresAt: string } {
    const now = Date.now();
    this.prune(now);
    const bytes = randomBytes(8);
    const raw = [...bytes].map((byte) => ALPHABET[byte % ALPHABET.length]).join("");
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    const expires = now + this.#ttlMs;
    this.#codes.set(code, expires);
    return { code, expiresAt: new Date(expires).toISOString() };
  }

  redeem(given: string): boolean {
    const raw = given.toUpperCase().replace(/[^0-9A-Z]/g, "");
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    const expires = this.#codes.get(code);
    this.#codes.delete(code);
    if (expires && expires >= Date.now()) {
      this.#wrong = 0;
      return true;
    }
    if (++this.#wrong >= MAX_WRONG_CODES) {
      this.#codes.clear();
      this.#wrong = 0;
    }
    return false;
  }
}

/** Formats an IPv4 or IPv6 address with a port for Host headers and HTTP URLs. */
export function formatHost(address: string, port: number): string {
  const bare = address.replace(/^\[|\]$/g, "");
  return bare.includes(":") ? `[${bare}]:${port}` : `${bare}:${port}`;
}

/** This computer's address on the local network: OMG_LAN_ADDRESS, else a private IPv4 of Wi-Fi or Ethernet first. */
export function lanAddress(): string | undefined {
  return process.env.OMG_LAN_ADDRESS || pickLanAddress(os.networkInterfaces());
}

// Check virtual names first: vEthernet and VirtualBox Host-Only Ethernet also match Ethernet.
function adapterRank(name: string): number {
  if (/vethernet|vmware|vmnet|virtualbox|vbox|hyper-v|wsl|docker|loopback|tailscale|zerotier|^(utun|tun|tap|virbr|br-)/i.test(name)) return 2;
  return /^(en|eth|wl)|wi-?fi|ethernet|以太网/i.test(name) ? 0 : 1;
}

/** Prefer Wi-Fi and Ethernet, then unknown adapters, preserving OS order within each group. */
export function pickLanAddress(interfaces: NodeJS.Dict<Pick<os.NetworkInterfaceInfo, "family" | "internal" | "address">[]>): string | undefined {
  for (const name of Object.keys(interfaces).sort((a, b) => adapterRank(a) - adapterRank(b))) {
    const found = interfaces[name]?.find(({ family, internal, address }) => family === "IPv4" && !internal && isPrivate(address));
    if (found) return found.address;
  }
  return undefined;
}

function isPrivate(address: string): boolean {
  const octets = parseIpv4Octets(address);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** What modules see of the local network listener. */
export interface LanAccess {
  /** The address, without a port, while listening. */
  address(): string | undefined;
  /** Whether the request carries a paired device's cookie. */
  allows(request: IncomingMessage): boolean;
  /** Hears the listener start and stop. */
  onChange(listener: () => void): void;
}

/** The engine on the local network: listening only while devices are paired. */
export class Lan implements LanAccess {
  readonly devices: Devices;
  readonly codes: PairCodes;
  readonly #makeServer: () => Server;
  readonly #findAddress: () => string | undefined;
  readonly #onDevicesChanged: ((event: DevicesChangedEvent) => void) | undefined;
  readonly #listeners: (() => void)[] = [];
  #server: Server | undefined;
  #address: string | undefined;
  #port = 0;
  #expiryTimer: NodeJS.Timeout | undefined;
  #transition: Promise<void> = Promise.resolve();

  constructor(options: { devices: Devices; makeServer: () => Server; address?: () => string | undefined; codeTtlMs?: number; onDevicesChanged?: (event: DevicesChangedEvent) => void }) {
    this.devices = options.devices;
    this.codes = new PairCodes(options.codeTtlMs);
    this.#makeServer = options.makeServer;
    this.#findAddress = options.address ?? lanAddress;
    this.#onDevicesChanged = options.onDevicesChanged;
  }

  /** Publishes the current paired device count and LAN listener state to subscribers. */
  notifyDevices(): void {
    this.#onDevicesChanged?.({ count: this.devices.list().length, listening: this.listening });
  }

  get url(): string | undefined {
    return this.#server ? `http://${this.host}` : undefined;
  }

  /** What a browser sends as Host: anything else is refused, against DNS rebinding. */
  get host(): string | undefined {
    return this.#server && this.#address ? formatHost(this.#address, this.#port) : undefined;
  }

  address(): string | undefined {
    return this.#server ? this.#address : undefined;
  }

  allows(request: IncomingMessage): boolean {
    const token = readCookie(request, this.devices.cookieName);
    return !!token && !!this.devices.find(token);
  }

  /** A paired device's request through the API: the cookie, and the browser rules. */
  allowsCall(request: IncomingMessage): boolean {
    return this.allows(request) && browserMayAsk(request);
  }

  onChange(listener: () => void): void {
    this.#listeners.push(listener);
  }

  /** Stops the LAN listener once all open pairing codes expire or are dropped and no device is paired. */
  reconcileIdle(): void {
    clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
    if (!this.#server || this.devices.list().length > 0) return;
    const until = this.codes.nextExpiry();
    if (until === undefined) {
      void this.stop().catch(() => {});
      return;
    }
    this.#expiryTimer = setTimeout(() => this.reconcileIdle(), Math.max(0, until - Date.now()) + 10);
    this.#expiryTimer.unref();
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#transition.then(work, work);
    this.#transition = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #stopUnlocked(): Promise<void> {
    clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
    await this.devices.flush();
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    this.#address = undefined;
    this.#port = 0;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const listener of this.#listeners) listener();
    this.notifyDevices();
  }

  async #startUnlocked(): Promise<string> {
    const address = this.#findAddress()?.replace(/^\[|\]$/g, "");
    if (this.#server) {
      if (!address) {
        await this.#stopUnlocked();
        throw new EngineError("unavailable", "This computer isn't on a local network (no private IPv4 address). Join the same Wi-Fi as the phone.");
      }
      if (this.#address === address) return this.url!;
      await this.#stopUnlocked();
    }
    if (!address) throw new EngineError("unavailable", "This computer isn't on a local network (no private IPv4 address). Join the same Wi-Fi as the phone.");
    let server = this.#makeServer();
    let port: number;
    try {
      port = await listenHttp(server, address, rememberedHttpPort(this.devices.port));
    } catch (cause) {
      // The port phones know is taken: a new one, and phones scan again.
      if ((cause as NodeJS.ErrnoException).code !== "EADDRINUSE") throw cause;
      server = this.#makeServer();
      port = await listenHttp(server, address);
    }
    this.#server = server;
    this.#address = address;
    this.#port = port;
    this.devices.port = this.#port;
    for (const listener of this.#listeners) listener();
    this.notifyDevices();
    if (this.codes.nextExpiry() !== undefined) this.reconcileIdle();
    return this.url!;
  }

  start(): Promise<string> {
    return this.#serialize(() => this.#startUnlocked());
  }

  /** Rebinds the listener if the computer switched Wi-Fi/networks or came back online with paired devices. */
  refresh(): Promise<void> {
    return this.#serialize(async () => {
      if (!this.#server && this.devices.list().length === 0) return;
      if (this.devices.list().length === 0 && this.codes.nextExpiry() === undefined) {
        if (this.#server) await this.#stopUnlocked();
        return;
      }
      const address = this.#findAddress()?.replace(/^\[|\]$/g, "");
      if (!address) {
        if (this.#server) await this.#stopUnlocked();
        return;
      }
      if (this.#server && this.#address === address) return;
      await this.#startUnlocked();
    });
  }

  stop(): Promise<void> {
    return this.#serialize(() => this.#stopUnlocked());
  }

  get listening(): boolean {
    return !!this.#server;
  }
}

/** The QR code as text, two rows to a line. Light modules are blocks, so it reads on a dark terminal. */
function qrText(text: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  const margin = 2;
  const light = (row: number, column: number) => row < 0 || column < 0 || row >= size || column >= size || !qr.isDark(row, column);
  const lines: string[] = [];
  for (let row = -margin; row < size + margin; row += 2) {
    let line = "";
    for (let column = -margin; column < size + margin; column++) {
      const top = light(row, column);
      const bottom = light(row + 1, column);
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

function qrSvg(text: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
}

const since = (iso: string) => {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
};

export function lanEntries(lan: Lan): Entry[] {
  return [
    defineEntry({
      name: "pair",
      command: ["device", "pair"],
      agents: false,
      localOnly: true,
      summary: "Pair a phone on the same Wi-Fi to use OhMyGame from it",
      description:
        "Shows a QR code (and a code to type) that signs a phone in. The engine then listens on the local network while any device is paired, and stays running for them; `omg device list` lists them and `omg device remove` removes one. Traffic on the network is not encrypted: pair on networks you trust.",
      risk: "write",
      scope: "global",
      input: Type.Object({}),
      async run() {
        if (lan.devices.unreadable) throw new EngineError("conflict", "devices.json is from another version of OhMyGame; pairing here would lose it.");
        const url = await lan.start();
        const { code, expiresAt } = lan.codes.create();
        lan.reconcileIdle();
        const link = `${url}/pair#${code}`;
        const text = [
          qrText(link),
          "",
          `Scan it with the phone's camera, or open ${url}/pair and type ${code}.`,
          "The code works once, within 5 minutes. The phone must be on the same Wi-Fi.",
        ].join("\n");
        return { text, data: { url: link, code, expiresAt, svg: qrSvg(link) } };
      },
    }),
    defineEntry({
      name: "device_list",
      command: ["device", "list"],
      agents: false,
      summary: "List the paired phones and other devices",
      description: "Devices paired with `omg device pair`, and the address they use. `omg device remove <name>` removes one.",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run(_input, context) {
        const devices = lan.devices.list();
        if (devices.length && !context.lan) await lan.refresh().catch(() => {});
        const lines = devices.map((device) => `${device.name}  paired ${since(device.pairedAt)}, last used ${since(device.lastSeenAt)}  (${device.id})`);
        const where = lan.url ? `Listening on ${lan.url}.` : devices.length ? "Not listening: no local network." : "";
        const text = devices.length ? [...lines, where].join("\n") : "No paired devices. `omg device pair` pairs a phone.";
        return { text, data: { devices, ...(lan.url ? { url: lan.url } : {}) } };
      },
    }),
    defineEntry({
      name: "device_unpair",
      command: ["device", "remove"],
      agents: false,
      localOnly: true,
      summary: "Remove a paired device",
      description: "The device is signed out at once. With no devices left, the engine stops listening on the local network.",
      risk: "write",
      scope: "global",
      positional: ["device"],
      input: Type.Object({ device: Type.String({ minLength: 1, description: "The device's name or id, from `omg device list`" }) }),
      async run(input) {
        const device = lan.devices.revoke(input.device);
        if (!device) throw new EngineError("not_found", `No paired device called ${input.device}.`, { next: "omg device list" });
        await lan.devices.flush();
        const last = lan.devices.list().length === 0;
        if (last) await lan.stop();
        else lan.notifyDevices();
        return {
          text: `Unpaired ${device.name}.${last ? " No devices are paired, so the engine stopped listening on the local network." : ""}`,
          data: { device, listening: lan.listening },
        };
      },
    }),
  ];
}
