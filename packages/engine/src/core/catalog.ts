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

/** A validated, ready-to-commit replacement for one entry group. */
export interface PreparedGroupReplacement {
  readonly group: string;
  readonly entries: readonly Entry[];
  readonly problems: string[];
  readonly changed: boolean;
}

/** Every capability the engine offers, in one place: the CLI, MCP, SDK and UI all read it. */
export class EntryCatalog {
  readonly #entries = new Map<string, Entry>();
  readonly #commands = new Map<string, string>();
  readonly #groups = new Map<string, string[]>();
  /** Owner-scoped entry buckets (e.g. Plugin Studio-only dev plugins), isolated from the global catalog and `catalog.json`. */
  readonly #scoped = new Map<
    string,
    {
      entries: Map<string, Entry>;
      commands: Map<string, string>;
      groups: Map<string, string[]>;
      cachedSerialized?: { json: string; bytes: number };
    }
  >();
  #cachedSerialized: { json: string; bytes: number } | undefined;
  /** Called after a global group's entries change while the engine runs. */
  onChange: (() => void) | undefined;

  readonly engineVersion: string;

  constructor(engineVersion: string) {
    this.engineVersion = engineVersion;
  }

  #invalidateAllCaches(): void {
    this.#cachedSerialized = undefined;
    for (const bucket of this.#scoped.values()) bucket.cachedSerialized = undefined;
  }

  #entryProblem(
    entry: Entry,
    existingEntries: ReadonlyMap<string, Entry>,
    existingCommands: ReadonlyMap<string, string>,
  ): string | undefined {
    const { name, command, positional, input } = entry.descriptor;
    if (!NAME.test(name)) return `Entry name ${name} must be snake_case`;
    if (existingEntries.has(name)) return `Entry ${name} is registered twice`;
    if (!command.length || !command.every((word) => WORD.test(word)))
      return `Entry ${name} needs a kebab-case command path`;
    if (!entry.descriptor.provides && RESERVED.has(command[0]!)) return `Entry ${name} uses the reserved command word ${command[0]}`;
    const commandPath = command.join(" ");
    if (existingCommands.has(commandPath)) return `Entries ${existingCommands.get(commandPath)} and ${name} share the command ${commandPath}`;
    // A command that is also the start of a longer one would make arguments ambiguous.
    for (const other of existingCommands.keys())
      if (other.startsWith(`${commandPath} `) || commandPath.startsWith(`${other} `))
        return `Command ${commandPath} overlaps ${other}`;
    const properties = (input as { properties?: Record<string, unknown> }).properties ?? {};
    const flags = new Map<string, string>();
    for (const property of Object.keys(properties)) {
      const flag = flagName(property);
      if (RESERVED_FLAGS.has(flag)) return `Entry ${name} property ${property} clashes with the global flag --${flag}`;
      if (flags.has(flag)) return `Entry ${name} properties ${flags.get(flag)} and ${property} share the flag --${flag}`;
      flags.set(flag, property);
    }
    for (const property of positional ?? [])
      if (!(property in properties)) return `Entry ${name} lists unknown positional ${property}`;
    const patternIssue = schemaPatternProblem(input);
    if (patternIssue) return `Entry ${name} schema ${patternIssue}`;
    if (entry.descriptor.risk === "public" && !entry.preview) return `Public entry ${name} needs a preview`;
    return undefined;
  }

  register(...entries: Entry[]): this {
    for (const entry of entries) {
      const problem = this.#entryProblem(entry, this.#entries, this.#commands);
      if (problem) throw new Error(problem);
      this.#entries.set(entry.descriptor.name, entry);
      this.#commands.set(entry.descriptor.command.join(" "), entry.descriptor.name);
      this.#invalidateAllCaches();
    }
    return this;
  }

  /**
   * Stage 1 of atomic group replacement: validates `entries` against all entries outside `group` without mutating
   * the catalog, and detects whether the group's descriptors actually changed.
   */
  prepareGroupReplacement(group: string, entries: Entry[]): PreparedGroupReplacement {
    const previousNames = this.#groups.get(group) ?? [];
    const previousSet = new Set(previousNames);
    const takenEntries = new Map<string, Entry>();
    const takenCommands = new Map<string, string>();
    for (const [name, entry] of this.#entries) {
      if (previousSet.has(name)) continue;
      takenEntries.set(name, entry);
      takenCommands.set(entry.descriptor.command.join(" "), name);
    }
    const valid: Entry[] = [];
    const problems: string[] = [];
    for (const entry of entries) {
      const problem = this.#entryProblem(entry, takenEntries, takenCommands);
      if (problem) {
        problems.push(problem);
        continue;
      }
      takenEntries.set(entry.descriptor.name, entry);
      takenCommands.set(entry.descriptor.command.join(" "), entry.descriptor.name);
      valid.push(entry);
    }
    const previousDescriptors = previousNames
      .map((name) => this.#entries.get(name)?.descriptor)
      .filter((descriptor): descriptor is NonNullable<typeof descriptor> => Boolean(descriptor));
    const nextDescriptors = valid.map((entry) => entry.descriptor);
    const changed = JSON.stringify(previousDescriptors) !== JSON.stringify(nextDescriptors);
    return { group, entries: valid, problems, changed };
  }

  /**
   * Stage 2 of atomic group replacement: swaps the group's entries in one step and fires `onChange` only when the
   * group's descriptors actually changed. Returns true when descriptors changed.
   */
  commitGroupReplacement(prepared: PreparedGroupReplacement): boolean {
    this.clearScopedGroup(prepared.group);
    const previous = this.#groups.get(prepared.group) ?? [];
    for (const name of previous) {
      const entry = this.#entries.get(name);
      if (entry) this.#commands.delete(entry.descriptor.command.join(" "));
      this.#entries.delete(name);
    }
    const names: string[] = [];
    for (const entry of prepared.entries) {
      this.#entries.set(entry.descriptor.name, entry);
      this.#commands.set(entry.descriptor.command.join(" "), entry.descriptor.name);
      names.push(entry.descriptor.name);
    }
    if (names.length) this.#groups.set(prepared.group, names);
    else this.#groups.delete(prepared.group);
    this.#invalidateAllCaches();
    if (prepared.changed) this.onChange?.();
    return prepared.changed;
  }

  /**
   * Stage 1 of atomic owner-scoped group replacement: validates `entries` against all global entries plus every other
   * group in `scopeKey` without mutating the catalog or touching `catalog.json`.
   */
  prepareScopedGroupReplacement(scopeKey: string, group: string, entries: Entry[]): PreparedGroupReplacement {
    const bucket = this.#scoped.get(scopeKey);
    const previousNames = bucket?.groups.get(group) ?? [];
    const previousSet = new Set(previousNames);
    const takenEntries = new Map<string, Entry>(this.#entries);
    const takenCommands = new Map<string, string>(this.#commands);
    // Exclude any global entries still belonging to `group` (e.g. when demoting global -> studio).
    for (const globalName of this.#groups.get(group) ?? []) {
      const entry = takenEntries.get(globalName);
      if (entry) takenCommands.delete(entry.descriptor.command.join(" "));
      takenEntries.delete(globalName);
    }
    if (bucket) {
      for (const [name, entry] of bucket.entries) {
        if (previousSet.has(name)) continue;
        takenEntries.set(name, entry);
        takenCommands.set(entry.descriptor.command.join(" "), name);
      }
    }
    const valid: Entry[] = [];
    const problems: string[] = [];
    for (const entry of entries) {
      const problem = this.#entryProblem(entry, takenEntries, takenCommands);
      if (problem) {
        problems.push(problem);
        continue;
      }
      takenEntries.set(entry.descriptor.name, entry);
      takenCommands.set(entry.descriptor.command.join(" "), entry.descriptor.name);
      valid.push(entry);
    }
    const previousDescriptors = previousNames
      .map((name) => bucket?.entries.get(name)?.descriptor)
      .filter((descriptor): descriptor is NonNullable<typeof descriptor> => Boolean(descriptor));
    const nextDescriptors = valid.map((entry) => entry.descriptor);
    const changed = JSON.stringify(previousDescriptors) !== JSON.stringify(nextDescriptors);
    return { group, entries: valid, problems, changed };
  }

  /**
   * Stage 2 of atomic owner-scoped group replacement: swaps `group` inside `scopeKey` (removing any stale copy from
   * global or other scopes) without modifying global `catalog.json` or firing global `onChange` unless global entries
   * were actually removed.
   */
  commitScopedGroupReplacement(scopeKey: string, prepared: PreparedGroupReplacement): boolean {
    if (this.#groups.has(prepared.group)) {
      this.replaceGroup(prepared.group, []);
    }
    for (const [otherScope] of this.#scoped) {
      if (otherScope !== scopeKey) this.#clearScopedGroupIn(otherScope, prepared.group);
    }
    let bucket = this.#scoped.get(scopeKey);
    if (!bucket && prepared.entries.length) {
      bucket = { entries: new Map(), commands: new Map(), groups: new Map() };
      this.#scoped.set(scopeKey, bucket);
    }
    if (bucket) {
      const previous = bucket.groups.get(prepared.group) ?? [];
      for (const name of previous) {
        const entry = bucket.entries.get(name);
        if (entry) bucket.commands.delete(entry.descriptor.command.join(" "));
        bucket.entries.delete(name);
      }
      const names: string[] = [];
      for (const entry of prepared.entries) {
        bucket.entries.set(entry.descriptor.name, entry);
        bucket.commands.set(entry.descriptor.command.join(" "), entry.descriptor.name);
        names.push(entry.descriptor.name);
      }
      if (names.length) bucket.groups.set(prepared.group, names);
      else bucket.groups.delete(prepared.group);
      bucket.cachedSerialized = undefined;
      if (!bucket.entries.size) this.#scoped.delete(scopeKey);
    }
    return prepared.changed;
  }

  /** Replaces an owner-scoped group (e.g. a Studio-only dev plugin). */
  replaceScopedGroup(scopeKey: string, group: string, entries: Entry[], options?: { strict?: boolean }): string[] {
    const prepared = this.prepareScopedGroupReplacement(scopeKey, group, entries);
    if (options?.strict && prepared.problems.length) return prepared.problems;
    this.commitScopedGroupReplacement(scopeKey, prepared);
    return prepared.problems;
  }

  #clearScopedGroupIn(scopeKey: string, group: string): boolean {
    const bucket = this.#scoped.get(scopeKey);
    if (!bucket) return false;
    const previous = bucket.groups.get(group);
    if (!previous) return false;
    for (const name of previous) {
      const entry = bucket.entries.get(name);
      if (entry) bucket.commands.delete(entry.descriptor.command.join(" "));
      bucket.entries.delete(name);
    }
    bucket.groups.delete(group);
    bucket.cachedSerialized = undefined;
    if (!bucket.entries.size) this.#scoped.delete(scopeKey);
    return true;
  }

  /** Removes `group` from any owner-scoped bucket that holds it. */
  clearScopedGroup(group: string): boolean {
    let removed = false;
    for (const scopeKey of this.#scoped.keys()) {
      if (this.#clearScopedGroupIn(scopeKey, group)) removed = true;
    }
    return removed;
  }

  /**
   * Replaces the entries a source owns, such as a plugin's. When `strict` is true, any validation/collision problem
   * leaves the previous group untouched and returns all problems without partial registration.
   */
  replaceGroup(group: string, entries: Entry[], options?: { strict?: boolean }): string[] {
    const prepared = this.prepareGroupReplacement(group, entries);
    if (options?.strict && prepared.problems.length) return prepared.problems;
    this.commitGroupReplacement(prepared);
    return prepared.problems;
  }

  /**
   * Atomically replaces multiple entry groups against one shared validation snapshot (so cross-group entry transfers
   * validate cleanly and strict groups roll back cleanly without colliding with earlier groups) and emits at most one
   * `onChange` notification.
   */
  replaceGroups(updates: { group: string; entries: Entry[]; strict?: boolean }[]): Map<string, string[]> {
    const problemsByGroup = new Map<string, string[]>();
    if (!updates.length) return problemsByGroup;
    // Deduplicate by group (last update wins) so a group never collides with itself within one batch.
    const dedupedMap = new Map<string, { group: string; entries: Entry[]; strict?: boolean }>();
    for (const update of updates) dedupedMap.set(update.group, update);
    const deduped = [...dedupedMap.values()];
    const affectedGroups = new Set(deduped.map((update) => update.group));
    const rolledBack = new Set<string>();
    let staged = new Map<string, Entry[]>();
    let anyChanged = false;

    for (;;) {
      problemsByGroup.clear();
      staged = new Map<string, Entry[]>();
      anyChanged = false;
      const shadowEntries = new Map(this.#entries);
      const shadowCommands = new Map(this.#commands);
      // Evict only non-rolled-back groups so any strict group pinned on an earlier pass stays protected in the shadow.
      for (const group of affectedGroups) {
        if (rolledBack.has(group)) continue;
        for (const name of this.#groups.get(group) ?? []) {
          const entry = shadowEntries.get(name);
          if (entry) shadowCommands.delete(entry.descriptor.command.join(" "));
          shadowEntries.delete(name);
        }
      }
      let newlyRolledBack = false;
      for (const update of deduped) {
        const accepted: Entry[] = [];
        const problems: string[] = [];
        const groupEntries = new Map(shadowEntries);
        const groupCommands = new Map(shadowCommands);
        if (rolledBack.has(update.group)) {
          // Validate against shadow without this group's own current entries just to report accurate problems.
          for (const name of this.#groups.get(update.group) ?? []) {
            const entry = groupEntries.get(name);
            if (entry) groupCommands.delete(entry.descriptor.command.join(" "));
            groupEntries.delete(name);
          }
        }
        for (const entry of update.entries) {
          const problem = this.#entryProblem(entry, groupEntries, groupCommands);
          if (problem) {
            problems.push(problem);
            continue;
          }
          groupEntries.set(entry.descriptor.name, entry);
          groupCommands.set(entry.descriptor.command.join(" "), entry.descriptor.name);
          accepted.push(entry);
        }
        problemsByGroup.set(update.group, problems);
        if (rolledBack.has(update.group) || (update.strict && problems.length)) {
          if (!rolledBack.has(update.group)) {
            rolledBack.add(update.group);
            newlyRolledBack = true;
          }
          const kept = (this.#groups.get(update.group) ?? [])
            .map((name) => this.#entries.get(name))
            .filter((entry): entry is Entry => Boolean(entry));
          staged.set(update.group, kept);
        } else {
          for (const entry of accepted) {
            shadowEntries.set(entry.descriptor.name, entry);
            shadowCommands.set(entry.descriptor.command.join(" "), entry.descriptor.name);
          }
          staged.set(update.group, accepted);
          if ((this.#groups.get(update.group)?.length ?? 0) > 0 || accepted.length > 0) anyChanged = true;
        }
      }
      if (!newlyRolledBack) break;
    }

    for (const group of affectedGroups) {
      for (const name of this.#groups.get(group) ?? []) {
        const entry = this.#entries.get(name);
        if (entry) this.#commands.delete(entry.descriptor.command.join(" "));
        this.#entries.delete(name);
      }
    }
    for (const [group, entries] of staged) {
      const names: string[] = [];
      for (const entry of entries) {
        this.#entries.set(entry.descriptor.name, entry);
        this.#commands.set(entry.descriptor.command.join(" "), entry.descriptor.name);
        names.push(entry.descriptor.name);
      }
      if (names.length) this.#groups.set(group, names);
      else this.#groups.delete(group);
    }
    this.#invalidateAllCaches();
    if (anyChanged) this.onChange?.();
    return problemsByGroup;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(name: string): Entry | undefined {
    return this.#entries.get(name);
  }

  /** Looks up `name` in `scopeKey` (when provided) before falling back to the global catalog. */
  getForScope(name: string, scopeKey?: string): Entry | undefined {
    return (scopeKey ? this.#scoped.get(scopeKey)?.entries.get(name) : undefined) ?? this.#entries.get(name);
  }

  /** Entries registered in `scopeKey` (optionally restricted to one `group`). */
  entriesInScope(scopeKey: string, group?: string): Entry[] {
    const bucket = this.#scoped.get(scopeKey);
    if (!bucket) return [];
    if (!group) return [...bucket.entries.values()];
    return (bucket.groups.get(group) ?? [])
      .map((name) => bucket.entries.get(name))
      .filter((entry): entry is Entry => Boolean(entry));
  }

  /** Pre-serialized JSON and UTF-8 byte length of `document()`, invalidated whenever entries change. */
  serialized(): { json: string; bytes: number } {
    if (!this.#cachedSerialized) {
      const json = JSON.stringify(this.document());
      this.#cachedSerialized = { json, bytes: Buffer.byteLength(json) };
    }
    return this.#cachedSerialized;
  }

  /** Pre-serialized JSON for global + `scopeKey` entries (or global alone when `scopeKey` has no scoped entries). */
  serializedForScope(scopeKey?: string): { json: string; bytes: number } {
    if (!scopeKey) return this.serialized();
    const bucket = this.#scoped.get(scopeKey);
    if (!bucket || !bucket.entries.size) return this.serialized();
    if (!bucket.cachedSerialized) {
      const json = JSON.stringify(this.documentForScope(scopeKey));
      bucket.cachedSerialized = { json, bytes: Buffer.byteLength(json) };
    }
    return bucket.cachedSerialized;
  }

  document(): Catalog {
    const entries = [...this.#entries.values()]
      .map((entry) => entry.descriptor)
      .sort((a, b) => a.command.join(" ").localeCompare(b.command.join(" ")));
    return { protocolVersion: PROTOCOL_VERSION, engineVersion: this.engineVersion, entries };
  }

  /** Global catalog merged with owner-scoped entries for `scopeKey` (sorted identically to `document()`). */
  documentForScope(scopeKey?: string): Catalog {
    if (!scopeKey) return this.document();
    const bucket = this.#scoped.get(scopeKey);
    if (!bucket || !bucket.entries.size) return this.document();
    const entries = [...this.#entries.values(), ...bucket.entries.values()]
      .map((entry) => entry.descriptor)
      .sort((a, b) => a.command.join(" ").localeCompare(b.command.join(" ")));
    return { protocolVersion: PROTOCOL_VERSION, engineVersion: this.engineVersion, entries };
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
