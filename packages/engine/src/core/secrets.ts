// Where the engine keeps a secret: the system's keychain when it has one that works, else a file only this user
// can read. One item per engine home, so a test or second home never sees another's.
//
// OMG_KEYCHAIN chooses: unset for the system's (macOS Keychain through `security`, Linux Secret Service through
// `secret-tool`), `file` for the file only, `secret-tool` for Secret Service anywhere, or the path of a macOS
// keychain file. Tests and experiments use `file` or a keychain they made; never the person's login keychain.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { replaceWith } from "./stored.ts";

const SERVICE = "OhMyGame";
const TIMEOUT_MS = 15_000;

/** The store can't be used here (no keychain, locked, no session bus): use the next one. */
class Unusable extends Error {}

interface Store {
  /** Where it is kept, for people. */
  readonly label: string;
  /** undefined when there is nothing; throws Unusable when the store can't be read. */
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
    } catch {
      return undefined;
    }
  }

  write(value: string) {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, value, { mode: 0o600 });
    try {
      replaceWith(temporary, this.file);
    } catch (cause) {
      rmSync(temporary, { force: true });
      throw cause;
    }
  }

  delete() {
    rmSync(this.file, { force: true });
  }
}

/** What the keychain shows for an item: the sign-in, or the second secret named after `#`. */
const itemLabel = (account: string) => `${SERVICE} ${account.includes("#") ? account.slice(account.lastIndexOf("#") + 1) : "sign-in"}`;

const run = (command: string, args: string[], input?: string) => {
  const result = spawnSync(command, args, { input, encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true });
  if (result.error) throw new Unusable(`${command}: ${result.error.message}`);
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
    // 44: no such item (or no such keychain).
    if (result.status === 44) return undefined;
    if (result.status !== 0) throw new Unusable(result.stderr.trim());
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
    // Nothing found exits 1 quietly; no session bus or a locked keyring says why.
    if (result.stderr.trim()) throw new Unusable(result.stderr.trim());
    return undefined;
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
 * A secret of an engine home: in the system's keychain if it works, else in `<home>/<file>`. Never in both: a
 * value that made it into the keychain is removed from the file.
 */
export class Secret {
  readonly #system: Store | undefined;
  readonly #file: FileStore;
  #where: string;
  /** Cached result of system keychain reads so hot paths don't spawn `security` / `secret-tool` on every call. */
  #cached: { value: string | undefined } | undefined;

  /** `item` names a second secret of the same home (the plugins' keys), kept apart from the sign-in. */
  constructor(home: string, file: string, item?: string) {
    this.#system = systemStore(`${path.resolve(home)}${item ? `#${item}` : ""}`);
    this.#file = new FileStore(path.join(home, file));
    this.#where = this.#system?.label ?? this.#file.label;
  }

  /** Where the value is (or would go). */
  get keptIn(): string {
    return this.#where;
  }

  read(): string | undefined {
    // A fallback file exists only when a keychain write couldn't complete (e.g., locked keychain) or before keychain
    // storage: reading it first prevents an older stale keychain entry from overwriting a newer rotated token.
    const fromFile = this.#file.read();
    if (fromFile !== undefined) {
      this.#where = this.#file.label;
      return fromFile;
    }
    if (this.#system) {
      if (this.#cached !== undefined) return this.#cached.value;
      try {
        const value = this.#system.read();
        if (value !== undefined) {
          this.#where = this.#system.label;
          this.#cached = { value };
          return value;
        }
        this.#cached = { value: undefined };
        return undefined;
      } catch {
        // Keychain may be locked or unavailable: don't cache a transient failure.
        return undefined;
      }
    }
    return undefined;
  }

  write(value: string): void {
    this.#cached = undefined;
    if (this.#system) {
      try {
        this.#system.write(value);
        this.#file.delete();
        this.#where = this.#system.label;
        this.#cached = { value };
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
    try {
      this.#system?.delete();
    } catch {
      // Nothing there to remove.
    }
    this.#file.delete();
    if (this.#system) this.#cached = { value: undefined };
  }
}
