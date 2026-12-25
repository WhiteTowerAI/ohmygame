// Where the engine keeps a secret: the system's keychain when it has one that works, else a file only this user
// can read. One item per engine home, so a test or second home never sees another's.
//
// OMG_KEYCHAIN chooses: unset for the system's (macOS Keychain through `security`, Linux Secret Service through
// `secret-tool`), `file` for the file only, `secret-tool` for Secret Service anywhere, or the path of a macOS
// keychain file. Tests and experiments use `file` or a keychain they made; never the person's login keychain.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { EngineError } from "./errors.ts";
import { writeAtomicSync } from "./stored.ts";

const SERVICE = "OhMyGame";
const TIMEOUT_MS = 15_000;
/** `secret-tool` stderr when there is no D-Bus session bus or Secret Service daemon (fall back to the private file). */
const NO_SECRET_SERVICE = /\bd-?bus\b|(?:session|message) bus|autolaunch|not provided by any \.service files|org\.freedesktop\.DBus\.Error\.(?:ServiceUnknown|NoServer|Spawn)/i;

/** The store isn't available here (no keychain, no `secret-tool`, no session bus): use the next one. */
class Unusable extends Error {}

/** An existing store couldn't be read right now (locked keychain, unreadable file): never treat as empty on write. */
class Locked extends Error {}

interface Store {
  /** Where it is kept, for people. */
  readonly label: string;
  /** undefined when there is nothing; throws Unusable when absent here or Locked when temporarily unreadable. */
  read(): string | undefined;
  /** Throws Unusable when the value didn't stick. */
  write(value: string): void;
  delete(): void;
}

class FileStore implements Store {
  readonly label = "a file only you can read";
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  read() {
    try {
      return readFileSync(this.file, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw new Locked(cause instanceof Error ? cause.message : String(cause));
    }
  }

  write(value: string) {
    writeAtomicSync(this.file, value, 0o600);
  }

  delete() {
    rmSync(this.file, { force: true });
  }
}

/** What the keychain shows for an item: the sign-in, or the second secret named after `#`. */
const itemLabel = (account: string) => `${SERVICE} ${account.includes("#") ? account.slice(account.lastIndexOf("#") + 1) : "sign-in"}`;

const run = (command: string, args: string[], input?: string) => {
  const result = spawnSync(command, args, { input, encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true });
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Locked(`${command}: ${result.error.message}`);
    throw new Unusable(`${command}: ${result.error.message}`);
  }
  return result;
};

/** macOS Keychain. The value goes in through stdin (`security -i`), never on a command line others can see. */
class KeychainStore implements Store {
  readonly label = "macOS Keychain";
  readonly #account: string;
  readonly #keychain: string[];

  constructor(account: string, keychain?: string) {
    this.#account = account;
    this.#keychain = keychain ? [keychain] : [];
  }

  /** `security` given a keychain file that isn't there writes to the login keychain instead, without a word. */
  #check() {
    if (this.#keychain[0] && !existsSync(this.#keychain[0])) throw new Unusable(`No keychain at ${this.#keychain[0]}.`);
  }

  read() {
    this.#check();
    const result = run("security", ["find-generic-password", "-s", SERVICE, "-a", this.#account, "-w", ...this.#keychain]);
    // 44: no such item; 50: no such keychain (e.g. headless session without a login keychain).
    if (result.status === 44) return undefined;
    if (result.status === 50) throw new Unusable(result.stderr.trim() || "No keychain available.");
    if (result.status !== 0) throw new Locked(result.stderr.trim() || `security exited ${result.status ?? result.signal}`);
    return Buffer.from(result.stdout.trim(), "base64").toString("utf8");
  }

  write(value: string) {
    this.#check();
    const quote = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;
    const encoded = Buffer.from(value, "utf8").toString("base64");
    const keychain = this.#keychain.map(quote).join(" ");
    run("security", ["-i"], `add-generic-password -U -s ${quote(SERVICE)} -a ${quote(this.#account)} -l ${quote(itemLabel(this.#account))} -w ${encoded} ${keychain}\n`);
    // `security -i` exits 0 whatever happened: read it back.
    if (this.read() !== value) throw new Unusable("The keychain didn't keep the value.");
  }

  delete() {
    this.#check();
    run("security", ["delete-generic-password", "-s", SERVICE, "-a", this.#account, ...this.#keychain]);
  }
}

/** Linux Secret Service (GNOME Keyring, KWallet) through libsecret's `secret-tool`; the value goes through stdin. */
class SecretToolStore implements Store {
  readonly label = "the system keyring";
  readonly #attributes: string[];

  constructor(account: string) {
    this.#attributes = ["service", SERVICE, "account", account];
  }

  read() {
    const result = run("secret-tool", ["lookup", ...this.#attributes]);
    if (result.status === 0) return result.stdout;
    const message = result.stderr.trim();
    if (message) {
      if (NO_SECRET_SERVICE.test(message)) throw new Unusable(message);
      throw new Locked(message);
    }
    // Nothing found exits 1 quietly; any other non-zero exit or signal means the lookup didn't complete.
    if (result.status === 1) return undefined;
    throw new Locked(`secret-tool exited ${result.status ?? result.signal}`);
  }

  write(value: string) {
    const result = run("secret-tool", ["store", `--label=${itemLabel(this.#attributes[3]!)}`, ...this.#attributes], value);
    if (result.status !== 0) throw new Unusable(result.stderr.trim() || `secret-tool exited ${result.status}`);
  }

  delete() {
    run("secret-tool", ["clear", ...this.#attributes]);
  }
}

function systemStore(account: string): Store | undefined {
  const chosen = process.env.OMG_KEYCHAIN;
  if (chosen === "file") return undefined;
  if (chosen === "secret-tool") return new SecretToolStore(account);
  if (chosen) return new KeychainStore(account, chosen);
  if (process.platform === "darwin") return new KeychainStore(account);
  if (process.platform === "linux") return new SecretToolStore(account);
  return undefined;
}

/**
 * Process-wide mutation epoch per `(account, keychainMode)` so sibling `Secret` instances invalidate their own
 * instance cache when another instance writes or deletes, while newly constructed instances still read live state
 * (preserving locked-keyring semantics in `test/stored.test.ts`).
 */
const keychainEpoch = new Map<string, number>();
const currentEpoch = (key: string) => keychainEpoch.get(key) ?? 0;
const bumpEpoch = (key: string) => {
  const next = currentEpoch(key) + 1;
  keychainEpoch.set(key, next);
  return next;
};

/**
 * A secret of an engine home: in the system's keychain if it works, else in `<home>/<file>`. Never in both: a
 * value that made it into the keychain is removed from the file.
 */
export class Secret {
  readonly #system: Store | undefined;
  readonly #file: FileStore;
  readonly #cacheKey: string;
  #where: string;
  /** Per-instance cached result of system keychain reads, invalidated automatically when any sibling mutates. */
  #cached: { epoch: number; value: string | undefined } | undefined;

  /** `item` names a second secret of the same home (the plugins' keys), kept apart from the sign-in. */
  constructor(home: string, file: string, item?: string) {
    const account = `${path.resolve(home)}${item ? `#${item}` : ""}`;
    this.#system = systemStore(account);
    this.#file = new FileStore(path.join(home, file));
    this.#cacheKey = `${account}\0${process.env.OMG_KEYCHAIN ?? ""}`;
    this.#where = this.#system?.label ?? this.#file.label;
  }

  /** Where the value is (or would go). */
  get keptIn(): string {
    return this.#where;
  }

  read(options: { strict?: boolean } = {}): string | undefined {
    // A fallback file exists only when a keychain write couldn't complete (e.g., locked keychain) or before keychain
    // storage: reading it first prevents an older stale keychain entry from overwriting a newer rotated token.
    try {
      const fromFile = this.#file.read();
      if (fromFile !== undefined) {
        this.#where = this.#file.label;
        return fromFile;
      }
    } catch (cause) {
      if (options.strict && cause instanceof Locked) {
        throw new EngineError("unavailable", `Couldn't read existing secrets from ${this.#file.label}, so nothing was overwritten (${cause.message}).`);
      }
      return undefined;
    }
    if (this.#system) {
      const epoch = currentEpoch(this.#cacheKey);
      if (!options.strict && this.#cached !== undefined && this.#cached.epoch === epoch) return this.#cached.value;
      try {
        const value = this.#system.read();
        if (value !== undefined) {
          this.#where = this.#system.label;
          this.#cached = { epoch, value };
          return value;
        }
        this.#cached = { epoch, value: undefined };
        return undefined;
      } catch (cause) {
        // Keychain may be locked or unavailable: don't cache a transient failure.
        this.#cached = undefined;
        if (options.strict && cause instanceof Locked) {
          throw new EngineError("unavailable", `Couldn't read existing secrets from ${this.#system.label}, so nothing was overwritten (${cause.message}).`);
        }
        return undefined;
      }
    }
    return undefined;
  }

  write(value: string): void {
    this.#cached = undefined;
    const epoch = bumpEpoch(this.#cacheKey);
    if (this.#system) {
      try {
        this.#system.write(value);
        this.#file.delete();
        this.#where = this.#system.label;
        this.#cached = { epoch, value };
        return;
      } catch {
        // Fall back to the file; best-effort remove any stale system entry.
        try {
          this.#system.delete();
        } catch {
          // Keychain is unavailable.
        }
      }
    }
    this.#file.write(value);
    this.#where = this.#file.label;
  }

  delete(): void {
    this.#cached = undefined;
    const epoch = bumpEpoch(this.#cacheKey);
    try {
      this.#system?.delete();
    } catch {
      // Nothing there to remove.
    }
    this.#file.delete();
    if (this.#system) this.#cached = { epoch, value: undefined };
  }
}
