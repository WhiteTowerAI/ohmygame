import { PROTOCOL_VERSION, type Catalog, type InputIssue } from "@omg/protocol";
import { Errors } from "typebox/value";
import type { Entry } from "./entry.ts";
import { EngineError } from "./errors.ts";

const NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const WORD = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** Words the CLI keeps for itself. */
const RESERVED = new Set(["help", "call", "schema", "completion", "serve", "version", "job", "__complete"]);
/** Flags every command has; `--no-start` also rules out a boolean called `start`. */
const RESERVED_FLAGS = new Set(["json", "yes", "wait", "no-start", "start", "help", "version", "input"]);

/** The flag the CLI derives from a property: `aspectRatio` and `aspect_ratio` become `aspect-ratio`. */
export function flagName(property: string): string {
  return property.replace(/[A-Z]/g, (letter, index: number) => (index ? "-" : "") + letter.toLowerCase()).replaceAll("_", "-");
}

/** Every capability the engine offers, in one place: the CLI, MCP, SDK and UI all read it. */
export class EntryCatalog {
  readonly #entries = new Map<string, Entry>();
  readonly #commands = new Map<string, string>();

  readonly engineVersion: string;

  constructor(engineVersion: string) {
    this.engineVersion = engineVersion;
  }

  register(...entries: Entry[]): this {
    for (const entry of entries) {
      const { name, command, positional, input } = entry.descriptor;
      if (!NAME.test(name)) throw new Error(`Entry name ${name} must be snake_case`);
      if (this.#entries.has(name)) throw new Error(`Entry ${name} is registered twice`);
      if (!command.length || !command.every((word) => WORD.test(word)))
        throw new Error(`Entry ${name} needs a kebab-case command path`);
      if (RESERVED.has(command[0]!)) throw new Error(`Entry ${name} uses the reserved command word ${command[0]}`);
      const path = command.join(" ");
      if (this.#commands.has(path)) throw new Error(`Entries ${this.#commands.get(path)} and ${name} share the command ${path}`);
      // A command that is also the start of a longer one would make arguments ambiguous.
      for (const other of this.#commands.keys())
        if (other.startsWith(`${path} `) || path.startsWith(`${other} `))
          throw new Error(`Command ${path} overlaps ${other}`);
      const properties = (input as { properties?: Record<string, unknown> }).properties ?? {};
      const flags = new Map<string, string>();
      for (const property of Object.keys(properties)) {
        const flag = flagName(property);
        if (RESERVED_FLAGS.has(flag)) throw new Error(`Entry ${name} property ${property} clashes with the global flag --${flag}`);
        if (flags.has(flag)) throw new Error(`Entry ${name} properties ${flags.get(flag)} and ${property} share the flag --${flag}`);
        flags.set(flag, property);
      }
      for (const property of positional ?? [])
        if (!(property in properties)) throw new Error(`Entry ${name} lists unknown positional ${property}`);
      if (entry.descriptor.risk === "public" && !entry.preview) throw new Error(`Public entry ${name} needs a preview`);
      this.#entries.set(name, entry);
      this.#commands.set(path, name);
    }
    return this;
  }

  get(name: string): Entry | undefined {
    return this.#entries.get(name);
  }

  document(): Catalog {
    const entries = [...this.#entries.values()]
      .map((entry) => entry.descriptor)
      .sort((a, b) => a.command.join(" ").localeCompare(b.command.join(" ")));
    return { protocolVersion: PROTOCOL_VERSION, engineVersion: this.engineVersion, entries };
  }

  /** Checks input against the entry's schema, reporting every problem at once. */
  validate(entry: Entry, input: unknown): void {
    const issues: InputIssue[] = [...Errors(entry.schema, input)].map((error) => ({
      path: error.instancePath || "/",
      message: error.message,
    }));
    if (issues.length)
      throw new EngineError("invalid_input", `Invalid input for ${entry.descriptor.name}: ${issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`, {
        issues,
        next: `omg ${entry.descriptor.command.join(" ")} --help`,
      });
  }
}
