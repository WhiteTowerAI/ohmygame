// Desktop relay credential manager: exchanges Supabase JWT for a short-lived relay API key via
// `POST /api/v1/me/relay-credentials`, stores it in `<OMG_HOME>/relay.json` (keychain or 0600 file),
// deduplicates concurrent trades, reuses freshly rotated keys on staggered 401s, and pins generations.
import { type CloudClient, safeDashboardUrl } from "../account/cloud-client.ts";
import { withAbort } from "../account/module.ts";
import { EngineError } from "../core/errors.ts";
import { Secret } from "../core/secrets.ts";

export interface StoredRelayCredential {
  version: 2;
  /** The cloud origin and account id this credential belongs to. */
  cloud: string;
  user: string;
  credentialId: string;
  /** Normalized relay origin (e.g. `https://relay.ohmygame.ai` or `http://127.0.0.1:xxxx/relay`). */
  relayOrigin: string;
  apiKey: string;
  /** Optional unix milliseconds expiration timestamp. */
  expiresAtMs?: number;
  dashboardUrl?: string;
}

const EXPIRY_LEEWAY_MS = 30_000;

function parseExpiresAtMs(raw: number | string | null | undefined): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Handle unix seconds vs unix milliseconds.
    return raw < 10_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export class RelayCredentials {
  readonly #cloud: CloudClient;
  readonly #secret: Secret;
  #generation = 0;
  #held: StoredRelayCredential | undefined;
  #trading: { key: string; generation: number; promise: Promise<StoredRelayCredential> } | undefined;

  constructor(options: { home: string; cloud: CloudClient }) {
    this.#cloud = options.cloud;
    this.#secret = new Secret(options.home, "relay.json", "relay");
  }

  generation(): number {
    return this.#generation;
  }

  /** Returns the current dashboard URL cached in the active credential, if any. */
  cachedDashboardUrl(): string | undefined {
    const cloud = this.#cloud.cloudUrl();
    const user = this.#cloud.userId();
    if (!cloud || !user) return undefined;
    const current = this.#held ?? this.#read();
    return current && current.cloud === cloud && current.user === user ? current.dashboardUrl : undefined;
  }

  #isCurrent(cloud: string, user: string, generation: number): boolean {
    return this.#generation === generation && this.#cloud.userId() === user && this.#cloud.cloudUrl() === cloud;
  }

  #read(): StoredRelayCredential | undefined {
    try {
      const parsed = JSON.parse(this.#secret.read() ?? "null") as Partial<StoredRelayCredential> | null;
      if (
        parsed?.version === 2 &&
        typeof parsed.cloud === "string" &&
        typeof parsed.user === "string" &&
        typeof parsed.relayOrigin === "string" &&
        typeof parsed.apiKey === "string" &&
        parsed.apiKey.length > 0
      ) {
        return {
          version: 2,
          cloud: parsed.cloud,
          user: parsed.user,
          credentialId: typeof parsed.credentialId === "string" ? parsed.credentialId : "",
          relayOrigin: parsed.relayOrigin,
          apiKey: parsed.apiKey,
          ...(typeof parsed.expiresAtMs === "number" && Number.isFinite(parsed.expiresAtMs) ? { expiresAtMs: parsed.expiresAtMs } : {}),
          ...(safeDashboardUrl(parsed.dashboardUrl) ? { dashboardUrl: safeDashboardUrl(parsed.dashboardUrl) } : {}),
        };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  #usable(candidate: StoredRelayCredential | undefined, cloud: string, user: string, failedApiKey?: string): candidate is StoredRelayCredential {
    if (!candidate) return false;
    if (candidate.cloud !== cloud || candidate.user !== user) return false;
    if (failedApiKey && candidate.apiKey === failedApiKey) return false;
    if (candidate.expiresAtMs !== undefined && candidate.expiresAtMs - Date.now() <= EXPIRY_LEEWAY_MS) return false;
    return true;
  }

  /**
   * Returns a valid relay credential for the currently signed-in account, trading via
   * `POST /api/v1/me/relay-credentials` when missing, expired, or rotated (`failedApiKey`).
   */
  async get(signal?: AbortSignal, failedApiKey?: string): Promise<StoredRelayCredential> {
    const cloud = this.#cloud.cloudUrl();
    const user = this.#cloud.userId();
    if (!cloud) {
      throw new EngineError("unavailable", "OhMyGame's cloud isn't set up on this engine.", {
        next: "omg config set cloud.url <url>",
        retryable: false,
      });
    }
    if (!user) {
      throw new EngineError("auth_required", "Using OhMyGame's models needs you signed in to OhMyGame.", {
        next: "omg account login",
      });
    }
    const generation = this.#generation;
    const key = `${cloud}\0${user}`;
    if (this.#trading?.key === key && this.#trading.generation === generation) {
      return withAbort(this.#trading.promise, signal);
    }
    const existing = this.#usable(this.#held, cloud, user, failedApiKey)
      ? this.#held
      : (() => {
          const fromDisk = this.#read();
          return this.#usable(fromDisk, cloud, user, failedApiKey) ? fromDisk : undefined;
        })();
    if (existing) {
      if (existing.dashboardUrl) this.#cloud.rememberDashboardUrl(existing.dashboardUrl);
      this.#held = existing;
      return existing;
    }
    // Decouple shared credential trade from any single caller's abort signal.
    const promise = this.#trade(cloud, user, generation).finally(() => {
      if (this.#trading?.promise === promise) this.#trading = undefined;
    });
    this.#trading = { key, generation, promise };
    return withAbort(promise, signal);
  }

  async #trade(cloud: string, user: string, generation: number): Promise<StoredRelayCredential> {
    const data = await this.#cloud.relayCredentials();
    if (!this.#isCurrent(cloud, user, generation)) {
      throw new EngineError("auth_required", "Your sign-in has ended. Sign in again.", {
        next: "omg account login",
      });
    }
    const dashboardUrl = safeDashboardUrl(data.dashboard_url);
    const expiresAtMs = parseExpiresAtMs(data.expires_at);
    const credential: StoredRelayCredential = {
      version: 2,
      cloud,
      user,
      credentialId: data.credential_id ?? "",
      relayOrigin: data.relay_origin,
      apiKey: data.api_key,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      ...(dashboardUrl ? { dashboardUrl } : {}),
    };
    this.#secret.write(JSON.stringify(credential));
    this.#held = credential;
    return credential;
  }

  /** Bumps generation and wipes cached + persisted relay credentials (on sign-out / account switch). */
  forget(): void {
    this.#generation += 1;
    this.#held = undefined;
    this.#trading = undefined;
    this.#secret.delete();
  }
}
