// Interactive authentication manager for Pi built-in providers (OAuth subscriptions and multi-step cloud logins).
// Runs `ModelRuntime.login()` against `<home>/pi/auth.json` and streams `provider.auth` events over the engine's
// standard event bus so Web UI, desktop shell, and CLI all drive the same catalog entries.
import { randomUUID } from "node:crypto";
import type { ProviderAuthEvent, ProviderAuthMethodType, ProviderAuthNotification, ProviderAuthPrompt } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { createPiRuntimeForHome, type PiInteraction, type PiNotificationInput, type PiPromptInput, type PiRuntimeLike } from "./pi-runtime.ts";

interface PendingPrompt {
  id: string;
  secret: boolean;
  optional: boolean;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
}

interface AuthOperation {
  id: string;
  providerId: string;
  piProviderId: string;
  method: ProviderAuthMethodType;
  controller: AbortController;
  events: ProviderAuthEvent[];
  pending?: PendingPrompt;
  finished: boolean;
  settled: Promise<void>;
  waiters: Set<() => void>;
}

export interface AuthOperationSnapshot {
  operationId: string;
  provider: string;
  method: ProviderAuthMethodType;
  events: ProviderAuthEvent[];
  finished: boolean;
}

export interface PiAuthManagerOptions {
  home: string;
  publish: (event: ProviderAuthEvent) => void;
  getDeviceId: () => string;
  onCredentialsChanged: (providerId: string, piProviderId: string, method: ProviderAuthMethodType) => void | Promise<void>;
  /** Optional runtime factory override for tests. */
  createRuntime?: (home: string) => Promise<PiRuntimeLike>;
}

const MAX_OPERATIONS = 32;
const INITIAL_EVENT_WAIT_MS = 2_500;
const RESPOND_NEXT_EVENT_WAIT_MS = 1_500;

export class PiAuthManager {
  readonly #operations = new Map<string, AuthOperation>();
  readonly #options: PiAuthManagerOptions;

  constructor(options: PiAuthManagerOptions) {
    this.#options = options;
  }

  async start(params: { providerId: string; piProviderId: string; method: ProviderAuthMethodType }): Promise<AuthOperationSnapshot> {
    this.#prune();
    // Cancel any earlier unfinished login for the same provider so localhost callback ports are released cleanly.
    this.#cancelForProvider(params.providerId);
    const runtime = await this.#runtime();
    const provider = runtime.getProvider(params.piProviderId);
    if (!provider) throw new EngineError("not_found", `Pi provider ${params.piProviderId} was not found.`);
    if (params.method === "oauth" && !provider.auth.oauth) {
      throw new EngineError("invalid_input", `OAuth sign-in is not available for ${params.providerId}.`);
    }
    if (params.method === "api_key" && !provider.auth.apiKey?.login) {
      throw new EngineError("invalid_input", `API key setup is not available for ${params.providerId}.`);
    }

    const controller = new AbortController();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const operation: AuthOperation = {
      id: randomUUID(),
      providerId: params.providerId,
      piProviderId: params.piProviderId,
      method: params.method,
      controller,
      events: [],
      finished: false,
      settled,
      waiters: new Set(),
    };
    this.#operations.set(operation.id, operation);

    const interaction: PiInteraction = {
      signal: controller.signal,
      notify: (notification) => {
        const mapped = toPublicNotification(notification);
        if (!mapped) return;
        this.#emit(operation, { type: "notification", notification: mapped });
      },
      prompt: (prompt) => this.#prompt(operation, prompt),
    };

    void runtime
      .login(params.piProviderId, params.method, interaction, { getDeviceId: this.#options.getDeviceId })
      .then(
        async () => {
          await runtime.settleCredentialWrites?.();
          await this.#options.onCredentialsChanged(params.providerId, params.piProviderId, params.method);
          this.#finish(operation, { type: "completed" });
        },
        (cause) => {
          this.#finish(
            operation,
            controller.signal.aborted
              ? { type: "cancelled" }
              : { type: "error", error: cause instanceof Error && cause.message ? cause.message : String(cause) },
          );
        },
      )
      .finally(resolveSettled);

    // Wait briefly for the first prompt or auth URL / device code so callers don't race SSE delivery.
    await this.#waitForEvent(operation, 0, INITIAL_EVENT_WAIT_MS);
    return this.#snapshot(operation);
  }

  /** Waits for an operation to finish (used by foreground CLI `omg provider login`), reporting URLs/device codes via `onProgress`. */
  async wait(operationId: string, options: { signal?: AbortSignal; onProgress?: (message: string) => void } = {}): Promise<AuthOperationSnapshot> {
    const operation = this.#operation(operationId);
    let reported = 0;
    let awaitingPrompt = false;
    const flush = () => {
      while (reported < operation.events.length) {
        const event = operation.events[reported++]!;
        if (event.type === "notification") {
          const line = describeNotification(event.notification);
          if (line) options.onProgress?.(line);
        } else if (event.type === "prompt" && operation.pending?.id === event.promptId) {
          awaitingPrompt = true;
        }
      }
    };
    flush();
    if (operation.finished || awaitingPrompt) return this.#snapshot(operation);
    const onAbort = () => this.cancel(operation.id);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (!operation.finished && !awaitingPrompt) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            operation.waiters.delete(wake);
            resolve();
          };
          operation.waiters.add(wake);
        });
        flush();
      }
      if (operation.finished) await operation.settled;
      return this.#snapshot(operation);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async respond(operationId: string, promptId: string, value: string): Promise<AuthOperationSnapshot> {
    const operation = this.#operation(operationId);
    if (!operation.pending || operation.pending.id !== promptId) {
      throw new EngineError("conflict", "Authentication prompt is no longer active.");
    }
    const trimmed = value.trim();
    if (operation.method === "api_key" && operation.pending.secret && (!operation.pending.optional || trimmed.length > 0) && !/^[\x21-\x7E]+$/.test(trimmed)) {
      throw new EngineError("invalid_input", "API key must contain only printable ASCII characters.");
    }
    const before = operation.events.length;
    const pending = operation.pending;
    operation.pending = undefined;
    pending.resolve(operation.method === "api_key" ? trimmed : value);
    await this.#waitForEvent(operation, before, RESPOND_NEXT_EVENT_WAIT_MS);
    return this.#snapshot(operation);
  }

  cancel(operationId: string): AuthOperationSnapshot {
    const operation = this.#operation(operationId);
    if (!operation.finished) {
      operation.controller.abort(new Error("Authentication cancelled"));
      operation.pending?.reject(new Error("Authentication cancelled"));
      operation.pending = undefined;
      this.#finish(operation, { type: "cancelled" });
    }
    return this.#snapshot(operation);
  }

  async logout(providerId: string, piProviderId: string): Promise<void> {
    this.#cancelForProvider(providerId);
    const runtime = await this.#runtime();
    if (runtime.getProvider(piProviderId)) {
      await runtime.logout(piProviderId);
      await runtime.settleCredentialWrites?.();
    }
  }

  stop(): void {
    for (const operation of this.#operations.values()) {
      if (!operation.finished) this.cancel(operation.id);
    }
  }

  #runtime(): Promise<PiRuntimeLike> {
    return this.#options.createRuntime ? this.#options.createRuntime(this.#options.home) : createPiRuntimeForHome(this.#options.home);
  }

  #cancelForProvider(providerId: string): void {
    for (const existing of this.#operations.values()) {
      if (!existing.finished && existing.providerId === providerId) {
        this.cancel(existing.id);
      }
    }
  }

  #operation(id: string): AuthOperation {
    const operation = this.#operations.get(id);
    if (!operation) throw new EngineError("not_found", "Authentication operation was not found or has expired.");
    return operation;
  }

  #prompt(operation: AuthOperation, prompt: PiPromptInput): Promise<string> {
    if (operation.finished || operation.controller.signal.aborted) return Promise.reject(new Error("Authentication cancelled"));
    if (operation.pending) return Promise.reject(new Error("Authentication already has an active prompt"));
    const promptId = randomUUID();
    const publicPrompt = toPublicPrompt(prompt);
    const optional = publicPrompt.type !== "select" && Boolean(publicPrompt.optional);
    return new Promise<string>((resolve, reject) => {
      operation.pending = { id: promptId, secret: prompt.type === "secret", optional, resolve, reject };
      this.#emit(operation, { type: "prompt", promptId, prompt: publicPrompt });
      prompt.signal?.addEventListener(
        "abort",
        () => {
          if (operation.pending?.id !== promptId) return;
          operation.pending = undefined;
          reject(new Error("Authentication prompt cancelled"));
        },
        { once: true },
      );
    });
  }

  #emit(
    operation: AuthOperation,
    body:
      | { type: "notification"; notification: ProviderAuthNotification }
      | { type: "prompt"; promptId: string; prompt: ProviderAuthPrompt }
      | { type: "completed" }
      | { type: "cancelled" }
      | { type: "error"; error: string },
    terminal = false,
  ): void {
    if (operation.finished) return;
    const event = {
      operationId: operation.id,
      provider: operation.providerId,
      seq: operation.events.length + 1,
      ...body,
    } as ProviderAuthEvent;
    operation.events.push(event);
    if (terminal) operation.finished = true;
    this.#options.publish(event);
    for (const wake of operation.waiters) wake();
  }

  #finish(operation: AuthOperation, body: { type: "completed" } | { type: "cancelled" } | { type: "error"; error: string }): void {
    if (operation.finished) return;
    operation.pending = undefined;
    this.#emit(operation, body, true);
  }

  async #waitForEvent(operation: AuthOperation, countBefore: number, timeoutMs: number): Promise<void> {
    if (!operation.finished && operation.events.length <= countBefore) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          operation.waiters.delete(wake);
          resolve();
        }, timeoutMs);
        const wake = () => {
          if (!operation.finished && operation.events.length <= countBefore) return;
          clearTimeout(timer);
          operation.waiters.delete(wake);
          resolve();
        };
        operation.waiters.add(wake);
      });
    }
    // Yield a macrotask turn if only a notification arrived so a prompt/completion immediately following it is included.
    if (!operation.finished && !operation.pending) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }

  #snapshot(operation: AuthOperation): AuthOperationSnapshot {
    return {
      operationId: operation.id,
      provider: operation.providerId,
      method: operation.method,
      events: [...operation.events],
      finished: operation.finished,
    };
  }

  #prune(): void {
    if (this.#operations.size < MAX_OPERATIONS) return;
    for (const [id, operation] of this.#operations) {
      if (operation.finished) this.#operations.delete(id);
    }
    if (this.#operations.size >= MAX_OPERATIONS) {
      throw new EngineError("conflict", "Too many authentication operations are in progress.");
    }
  }
}

function toPublicPrompt(prompt: PiPromptInput): ProviderAuthPrompt {
  if (prompt.type === "select") {
    return {
      type: "select",
      message: prompt.message,
      options: prompt.options.map((option) => ({ id: option.id, label: option.label })),
    };
  }
  const optional = /\((?:optional|blank\b[^)]*)\)|press\s+enter\s+to\s+continue/i.test(prompt.message);
  return {
    type: prompt.type,
    message: prompt.message,
    ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
    ...(optional ? { optional: true } : {}),
  };
}

function toPublicNotification(notification: PiNotificationInput): ProviderAuthNotification | undefined {
  if (notification.type === "auth_url" && typeof notification.url === "string") {
    return {
      type: "auth_url",
      url: notification.url,
      ...(typeof notification.instructions === "string" && notification.instructions ? { instructions: notification.instructions } : {}),
    };
  }
  if (notification.type === "device_code" && typeof notification.userCode === "string" && typeof notification.verificationUri === "string") {
    return {
      type: "device_code",
      userCode: notification.userCode,
      verificationUri: notification.verificationUri,
      ...(typeof notification.verificationUriComplete === "string" && notification.verificationUriComplete
        ? { verificationUriComplete: notification.verificationUriComplete }
        : {}),
      ...(typeof notification.instructions === "string" && notification.instructions ? { instructions: notification.instructions } : {}),
    };
  }
  if (notification.type === "progress" && typeof notification.message === "string") {
    return { type: "progress", message: notification.message };
  }
  if (notification.type === "info" && typeof notification.message === "string") {
    const links = Array.isArray(notification.links)
      ? notification.links
          .filter((item): item is { label: string; url: string } => Boolean(item && typeof item.label === "string" && typeof item.url === "string"))
          .map((item) => ({ label: item.label, url: item.url }))
      : undefined;
    return { type: "info", message: notification.message, ...(links?.length ? { links } : {}) };
  }
  return undefined;
}

export function describeNotification(notification: ProviderAuthNotification): string | undefined {
  if (notification.type === "auth_url") {
    return notification.instructions ? `${notification.instructions}\n${notification.url}` : `Open ${notification.url} in your browser to sign in.`;
  }
  if (notification.type === "device_code") {
    const target = notification.verificationUriComplete ?? notification.verificationUri;
    return `Enter code ${notification.userCode} at ${target}`;
  }
  if (notification.type === "progress" || notification.type === "info") {
    return notification.message;
  }
  return undefined;
}
