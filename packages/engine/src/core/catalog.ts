import { PROTOCOL_VERSION, type Catalog, type InputIssue } from "@omg/protocol";
import { Errors } from "typebox/value";
import type { Entry } from "./entry.ts";
import { EngineError } from "./errors.ts";

const NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
// Command words may start with a digit (`gen 3d`), but not be only digits, which read as arguments.
const WORD = /^(?![0-9]+$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Words the CLI keeps for itself. */
const RESERVED = new Set(["help", "call", "schema", "completion", "serve", "mcp", "setup", "claude", "codex", "version", "job", "__complete"]);
/** Flags every command has; `--no-start` also rules out a boolean called `start`. */
const RESERVED_FLAGS = new Set(["json", "yes", "wait", "no-start", "start", "help", "version", "input"]);

/** The flag the CLI derives from a property: `aspectRatio` and `aspect_ratio` become `aspect-ratio`. */
export function flagName(property: string): string {
  return property.replace(/[A-Z]/g, (letter, index: number) => (index ? "-" : "") + letter.toLowerCase()).replaceAll("_", "-");
}

/**
 * Returns why `pattern` is not a valid RE2-compatible JSON Schema regex, or `undefined` when it is safe for both
 * JavaScript and RE2-backed MCP clients (such as Go's `regexp`).
 */
export function re2PatternProblem(pattern: string): string | undefined {
  try {
    new RegExp(pattern);
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!inClass && next !== undefined) {
        if (next >= "1" && next <= "9") return `backreference "\\${next}" is not supported by RE2`;
        if (next === "k") return 'named backreference "\\k" is not supported by RE2';
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      if (pattern[i + 1] === "^") i++;
      if (pattern[i + 1] === "]") i++;
      continue;
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const next = pattern[i + 2];
      if (next === "=" || next === "!") return `lookahead "(?${next}" is not supported by RE2`;
      if (next === "<") {
        const after = pattern[i + 3];
        if (after === "=" || after === "!") return `lookbehind "(?<${after}" is not supported by RE2`;
        return 'named capture "(?<...>" is not supported by RE2';
      }
      if (next === ">") return 'atomic group "(?>" is not supported by RE2';
    }
  }
  if (inClass) return 'character class "[" is not closed in RE2';
  return undefined;
}

const SCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions"] as const;
const SCHEMA_SINGLES = ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames"] as const;
const SCHEMA_LISTS = ["items", "allOf", "anyOf", "oneOf", "prefixItems"] as const;

/** Walks a JSON Schema object and returns the first RE2-incompatible `pattern` (or `patternProperties` key) problem. */
export function schemaPatternProblem(schema: unknown, at = "/"): string | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const node = schema as Record<string, unknown>;
  if (typeof node.pattern === "string") {
    const issue = re2PatternProblem(node.pattern);
    if (issue) return `${at} pattern ${JSON.stringify(node.pattern)}: ${issue}`;
  }
  const child = (segment: string) => (at === "/" ? `/${segment}` : `${at}/${segment}`);
  for (const key of SCHEMA_MAPS) {
    const map = node[key];
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [name, sub] of Object.entries(map as Record<string, unknown>)) {
      if (key === "patternProperties") {
        const issue = re2PatternProblem(name);
        if (issue) return `${child(key)} key ${JSON.stringify(name)}: ${issue}`;
      }
      const found = schemaPatternProblem(sub, child(`${key}/${name}`));
      if (found) return found;
    }
  }
  for (const key of SCHEMA_SINGLES) {
    const found = schemaPatternProblem(node[key], child(key));
    if (found) return found;
  }
  for (const key of SCHEMA_LISTS) {
    const list = node[key];
    if (!Array.isArray(list)) continue;
    for (let index = 0; index < list.length; index++) {
      const found = schemaPatternProblem(list[index], child(`${key}/${index}`));
      if (found) return found;
    }
  }
  return undefined;
}

type Issue = { instancePath: string; message: string };
const at = (from: unknown, pointer: string) => pointer.split("/").slice(1).reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key.replaceAll("~1", "/").replaceAll("~0", "~")], from);
/** `input`'s problems; a failed `if` (one model's own limits) says what in its `then` failed, not only that it did. */
function explained(schema: unknown, input: unknown): Issue[] {
  return [...Errors(schema as never, input)].flatMap((error): Issue[] => {
    const part = error.keyword === "if" ? at(at(schema, error.schemaPath.slice(1)), `/${(error.params as { failingKeyword: string }).failingKeyword}`) : undefined;
    if (!part) return [error];
    return explained(part, at(input, error.instancePath)).map((inner) => ({ ...inner, instancePath: error.instancePath + inner.instancePath }));
  });
}

/** Every capability the engine offers, in one place: the CLI, MCP, SDK and UI all read it. */
export class EntryCatalog {
  readonly #entries = new Map<string, Entry>();
  readonly #commands = new Map<string, string>();
  readonly #groups = new Map<string, string[]>();
  #cachedDoc: { doc: Catalog; json: string; bytes: number } | undefined;
  #batchDepth = 0;
  #batchDirty = false;
  /** Called after a group's entries change while the engine runs. */
  onChange: (() => void) | undefined;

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
      if (!entry.descriptor.provides && RESERVED.has(command[0]!)) throw new Error(`Entry ${name} uses the reserved command word ${command[0]}`);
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
      const patternIssue = schemaPatternProblem(input);
      if (patternIssue) throw new Error(`Entry ${name} schema ${patternIssue}`);
      if (entry.descriptor.risk === "public" && !entry.preview) throw new Error(`Public entry ${name} needs a preview`);
      this.#entries.set(name, entry);
      this.#commands.set(path, name);
      this.#cachedDoc = undefined;
    }
    return this;
  }

  /** Coalesces multiple `replaceGroup` calls (such as startup plugin loading) into a single `onChange` notification. */
  async batch<T>(work: () => Promise<T> | T): Promise<T> {
    this.#batchDepth++;
    try {
      return await work();
    } finally {
      this.#batchDepth--;
      if (this.#batchDepth === 0 && this.#batchDirty) {
        this.#batchDirty = false;
        this.onChange?.();
      }
    }
  }

  /**
   * Replaces the entries a source owns, such as a plugin's. Entries
   * that can't be registered are left out and their problems returned.
   */
  replaceGroup(group: string, entries: Entry[]): string[] {
    const previous = this.#groups.get(group) ?? [];
    for (const name of previous) {
      const entry = this.#entries.get(name);
      if (entry) this.#commands.delete(entry.descriptor.command.join(" "));
      this.#entries.delete(name);
    }
    const names: string[] = [];
    const problems: string[] = [];
    for (const entry of entries) {
      try {
        this.register(entry);
        names.push(entry.descriptor.name);
      } catch (cause) {
        problems.push(cause instanceof Error ? cause.message : String(cause));
      }
    }
    if (names.length) this.#groups.set(group, names);
    else this.#groups.delete(group);
    if (previous.length || names.length) {
      this.#cachedDoc = undefined;
      if (this.#batchDepth > 0) this.#batchDirty = true;
      else this.onChange?.();
    }
    return problems;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(name: string): Entry | undefined {
    return this.#entries.get(name);
  }

  /** Memoized catalog document plus its pre-serialized JSON bytes, invalidated whenever entries change. */
  serialized(): { doc: Catalog; json: string; bytes: number } {
    if (!this.#cachedDoc) {
      const entries = [...this.#entries.values()]
        .map((entry) => entry.descriptor)
        .sort((a, b) => a.command.join(" ").localeCompare(b.command.join(" ")));
      const doc: Catalog = { protocolVersion: PROTOCOL_VERSION, engineVersion: this.engineVersion, entries };
      const json = JSON.stringify(doc);
      this.#cachedDoc = { doc, json, bytes: Buffer.byteLength(json) };
    }
    return this.#cachedDoc;
  }

  document(): Catalog {
    return this.serialized().doc;
  }

  /** Checks input against the entry's schema, reporting every problem at once. */
  validate(entry: Entry, input: unknown): void {
    const issues: InputIssue[] = explained(entry.schema, input).map((error) => ({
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
