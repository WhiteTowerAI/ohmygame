import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** The ages, in days, after which the file history can be cleared automatically; 0 keeps it. */
export const FILE_HISTORY_AUTO_CLEAR_DAYS = [0, 7, 30, 90, 365] as const;

/** What a new installation starts with. */
export const FILE_HISTORY_NEW_INSTALLATION_DAYS = 7;

/**
 * After how many days every project's file history is cleared automatically,
 * with its prune. Zero keeps it until the user clears it. A new installation
 * starts with `FILE_HISTORY_NEW_INSTALLATION_DAYS`, and one that already has
 * projects keeps its history, as before: see `settle`.
 */
export class FileHistorySettingsStore {
  #days = 0;
  #problem?: string;
  #loaded?: Promise<void>;
  #queue = Promise.resolve();
  readonly #file: string;
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
    this.#file = path.join(directory, "file-history-settings.json");
  }

  /**
   * Records, once, the choice of an installation that has made none: a new
   * one clears history older than a week, and one that already has projects
   * keeps its history, so that an update never clears what was kept. Runs
   * before anything makes a project.
   */
  settle(): Promise<void> {
    const run = this.#queue.then(async () => {
      await this.get();
      // A choice that was made, or settings that cannot be read, stay as they are.
      if (this.#problem) return;
      const saved = await readFile(this.#file).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
      if (saved) return;
      const projects = await readdir(path.join(this.#directory, "projects")).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return [];
      });
      await this.#write(projects.length ? 0 : FILE_HISTORY_NEW_INSTALLATION_DAYS);
    });
    this.#queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async get(): Promise<{ autoClearDays: number; problem?: string }> {
    await (this.#loaded ??= this.#load());
    return {
      autoClearDays: this.#days,
      ...(this.#problem ? { problem: this.#problem } : {}),
    };
  }

  set(autoClearDays: number): Promise<{ autoClearDays: number }> {
    const run = this.#queue.then(async () => {
      await this.get();
      if (this.#problem) throw new Error(this.#problem);
      if (!allowed(autoClearDays)) throw new Error("Invalid file history age");
      await this.#write(autoClearDays);
      return { autoClearDays };
    });
    this.#queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async #write(autoClearDays: number): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true });
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      await writeFile(
        temporary,
        JSON.stringify({ version: 1, autoClearDays }) + "\n",
        { mode: 0o600 },
      );
      await rename(temporary, this.#file);
    } finally {
      await rm(temporary, { force: true });
    }
    this.#days = autoClearDays;
  }

  async #load(): Promise<void> {
    try {
      const stored = JSON.parse(await readFile(this.#file, "utf8")) as Record<
        string,
        unknown
      >;
      if (
        stored.version !== 1 ||
        !allowed(stored.autoClearDays) ||
        Object.keys(stored).some(
          (key) => !["version", "autoClearDays"].includes(key),
        )
      )
        throw new Error("Unsupported settings");
      this.#days = stored.autoClearDays;
    } catch (cause) {
      // Settings that cannot be read clear nothing, and are left as they are.
      this.#days = 0;
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT")
        this.#problem =
          "File history settings cannot be read. Fix or remove file-history-settings.json before changing them.";
    }
  }
}

function allowed(days: unknown): days is number {
  return (FILE_HISTORY_AUTO_CLEAR_DAYS as readonly unknown[]).includes(days);
}
