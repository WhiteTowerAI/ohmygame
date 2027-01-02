// The public contract between the engine and every frontend. Plain HTTP and
// JSON so any language can speak it; the Rust CLI re-declares these shapes and
// end-to-end tests keep both sides in step. Runs in browsers too: no Node imports.
export const PROTOCOL_VERSION = 1;

/** How much an entry can affect: drives confirmation, budgets and permissions. */
export const RISKS = ["read", "write", "paid", "public", "secret"] as const;
export type Risk = (typeof RISKS)[number];

/** What a generation makes. */
export const PROVIDES = ["image", "video", "3d", "audio"] as const;
export type Provides = (typeof PROVIDES)[number];
/** The kinds of file a tool works on. */
export const TOOL_MEDIA = ["image", "video", "audio", "3d"] as const;
/**
 * A tool for files of these kinds: it takes one as `file` (a path in the project), needs nothing else, and answers
 * what it made as `files`. The canvas and the picture viewer offer it on such files, named `title` (text, or
 * language → text with "en").
 */
export interface Tool {
  media: (typeof TOOL_MEDIA)[number][];
  title: string | Record<string, string>;
}

/** `project` entries act on the project the caller's working folder is in. */
export type Scope = "global" | "project";

/** A JSON Schema object, as produced by typebox. */
export type JsonSchema = Record<string, unknown>;

/** One capability, as every frontend sees it. */
export interface EntryDescriptor {
  /** Unique snake_case name, e.g. `generate_image`. */
  name: string;
  /** CLI path in kebab-case words, e.g. `["gen", "image"]`. */
  command: string[];
  /** One line, shown in lists. */
  summary: string;
  /** Longer help, shown for this entry alone. */
  description?: string;
  risk: Risk;
  scope: Scope;
  /** Input properties that may be given by position, in order. */
  positional?: string[];
  /** An object schema; its properties become CLI flags. */
  input: JsonSchema;
  /** Not part of the stable contract yet; may change or go. */
  experimental?: boolean;
  /**
   * What it makes, for `omg gen` and the canvas: a model reached through those and by name (`omg call`), not a
   * command of its own.
   */
  provides?: Provides;
  /** True when a `provides` entry refreshes its model list dynamically via a declared `modelSource` entry. */
  dynamicModels?: true;
  tool?: Tool;
  /** What only a person does (signing in, pairing a phone): agents don't get it as an MCP tool unless `omg mcp --all`. */
  agents?: false;
  /**
   * It has the person's agent answer or work (their subscription or credits): a plugin may call it only once the
   * person let that plugin use their AI (`plugin_ai`).
   */
  ai?: true;
  /** Previews what it would do before doing it; pass `yes: true` (CLI `--yes`) to confirm. */
  preview?: true;
}

export interface Catalog {
  protocolVersion: number;
  engineVersion: string;
  entries: EntryDescriptor[];
}

/** What an entry returns. `text` is enough for people and agents; `data` is for `--json`. */
export interface CallResult {
  text: string;
  data?: unknown;
  /** Files the call wrote, as absolute paths. */
  files?: string[];
  /** URLs a person can open. */
  links?: string[];
}

export const ERROR_CODES = [
  "invalid_input",
  "not_found",
  "unauthorized",
  "auth_required",
  "unavailable",
  "conflict",
  "cancelled",
  "failed",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface InputIssue {
  /** JSON pointer into the input, `/` for the whole object. */
  path: string;
  message: string;
}

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  /** Optional machine-readable sub-code so frontends can localize without matching English prose. */
  reason?: string;
  /** A command that moves things forward, e.g. `omg account login`. */
  next?: string;
  /** Whether repeating the same call may succeed. */
  retryable: boolean;
  /** Every problem with the input, found in one pass. */
  issues?: InputIssue[];
  /** Correlates an immediate generation error with its job in the originating chat. */
  jobId?: string;
  /** Bounded diagnostics for a failed model request. Never includes headers or raw response bodies. */
  provider?: { model: string; httpStatus: number; code?: string; type?: string; requestId?: string };
}

export type JobStatus = "running" | "succeeded" | "failed" | "cancelled";

export interface JobProgress {
  message?: string;
  fraction?: number;
  /** True when the message asks the user to act (such as entering a device code or opening a sign-in URL). */
  prompt?: true;
}

export interface JobState {
  id: string;
  entry: string;
  status: JobStatus;
  /** The folder it was called from, for project entries. */
  cwd?: string;
  /** What it is about, shortly: the first argument, e.g. a prompt. */
  subject?: string;
  startedAt: string;
  finishedAt?: string;
  progress?: JobProgress;
  result?: CallResult;
  error?: ErrorBody;
}

/** What a public entry would do; call again with `yes=1` to do it. */
export interface ConfirmBody {
  text: string;
  data?: unknown;
}

export type CallResponse =
  | { ok: true; result: CallResult }
  | { ok: true; job: JobState }
  | { ok: false; confirm: ConfirmBody }
  | { ok: false; error: ErrorBody };

export const EVENT_TYPES = [
  "engine.ready",
  "job.started",
  "job.progress",
  "job.finished",
  "catalog.changed",
  "chat.status",
  "chat.finished",
  "chat.item",
  "chat.delta",
  "chat.helper",
  "chat.queue",
  "chat.later",
  "chat.changed",
  "canvas.changed",
  "preview.changed",
  "project.changed",
  "project.renamed",
  "project.plugins",
  "projects.changed",
  "skills.changed",
  "plugin.changed",
  "plugin.event",
  "plugin.logs",
  "providers.changed",
  "provider.auth",
  "account.changed",
  "devices.changed",
  "account.billing.changed",
  "account.quotas.changed",
  "relay.catalog.changed",
  "relay.health.changed",
  "update.changed",
  "ui.changed",
  "config.changed",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** `projects.changed`: projects were added to or removed from the engine's project list. */
export interface ProjectsChangedEvent {
  added?: string[];
  removed?: string[];
}

/** `devices.changed`: a phone paired or was removed, or the local network listener started or stopped. */
export interface DevicesChangedEvent {
  count: number;
  listening: boolean;
}

/** Health status reported by the relay for a model route. */
export type RelayModelHealth = "operational" | "degraded" | "unavailable";

export interface RelayModelCapabilities {
  context_length?: number;
  max_output_tokens?: number;
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  aspect_ratios?: string[];
  resolutions?: string[];
  durations?: number[];
  max_reference_images?: number;
  formats?: string[];
  voices?: string[];
  voice_required?: boolean;
}

export interface RelayModelPricing {
  quota_type?: number;
  billing_mode?: string;
  input_per_million_usd?: number;
  output_per_million_usd?: number;
  cache_read_per_million_usd?: number;
  cache_write_per_million_usd?: number;
  per_request_usd?: number;
  per_minute_usd?: number;
  credits_per_request?: number;
  tiers?: unknown[];
}

export interface RelayModel {
  id: string;
  name: string;
  vendor: string;
  description?: string;
  tags: string[];
  modalities: { input: string[]; output: string[] };
  endpoints: string[];
  capabilities: RelayModelCapabilities;
  billing_type: "plan_quota" | "free_daily_credits";
  routable: boolean;
  health: RelayModelHealth;
  pricing?: RelayModelPricing;
  entitled: boolean;
  active_multiplier: number | null;
  upgrade_plans: string[];
}

export type RelaySyncStatus = "fresh" | "not_modified" | "stale" | "failed";

export interface RelaySyncResult {
  status: RelaySyncStatus;
  revision?: string;
  healthRevision?: string;
  syncedAt?: number;
  added: string[];
  removed: string[];
  updated: string[];
  total: number;
  error?: string;
}

export interface RelayStateSnapshot {
  url: string;
  revision?: string;
  healthRevision?: string;
  entitlementRevision?: number;
  currentPlanKey?: string | null;
  syncedAt?: number;
  syncStatus: RelaySyncStatus | "idle";
  models: RelayModel[];
  agents: { pi: string[]; claude: string[]; codex: string[] };
  media: { image: string[]; video: string[]; audio: string[]; "3d": string[] };
}

export type PaymentMethod = "card" | "alipay" | "wechat_pay";
export type BillingMode = "recurring" | "prepaid";
export type CheckoutIntent = "subscribe" | "renew" | "upgrade";
export type CheckoutAttemptState =
  | "creating"
  | "open"
  | "processing"
  | "fulfilled"
  | "conflict"
  | "compensating"
  | "compensated"
  | "expired"
  | "failed";

export interface PurchaseOption {
  billing_mode: BillingMode;
  payment_methods: PaymentMethod[];
  price_minor: number;
  price: number;
  currency: string;
  interval: string;
  interval_count: number;
}

export interface PendingCheckout {
  id: string;
  order_id?: string;
  intent: CheckoutIntent;
  billing_mode: BillingMode;
  payment_method: PaymentMethod;
  plan_key: string;
  plan_name: string;
  state: CheckoutAttemptState;
  url?: string;
  expires_at: string;
}

export interface CheckoutProgress {
  id: string;
  order_id?: string;
  state: CheckoutAttemptState;
  fulfilled_revision: number | null;
  failure_code?: string;
}

export interface CheckoutPreviewRequest {
  plan_key: string;
  intent?: CheckoutIntent;
  billing_mode?: BillingMode;
  payment_method?: PaymentMethod;
}

export interface CheckoutPreview {
  intent: CheckoutIntent;
  billing_mode: BillingMode;
  payment_method: PaymentMethod;
  available_payment_methods: PaymentMethod[];
  plan_key: string;
  plan_name: string;
  amount_minor: number;
  amount: number;
  currency: string;
  interval: string;
  interval_count: number;
  quota_usd: number;
  resets_cycle: boolean;
  effective_starts_at: string;
  effective_ends_at: string;
  current_ends_at?: string | null;
  quote_token: string;
  expires_at: string;
}

export interface CheckoutAction {
  type: "redirect";
  url: string;
}

export interface CheckoutRequest extends CheckoutPreviewRequest {
  quote_token?: string;
}

export interface ReconcileTarget {
  checkoutId?: string;
  sessionId?: string;
  orderId?: string;
}

export interface CheckoutResult {
  checkout_id: string;
  order_id?: string;
  session_id: string;
  url: string;
  action: CheckoutAction;
}

export interface AccountBillingPeriod {
  started_at: string | null;
  ends_at: string | null;
  renews_at: string | null;
  current_cycle_ends_at?: string | null;
}

export interface AccountBillingPendingChange {
  plan_key: string;
  plan_name: string;
  effective_at: string;
  kind?: "upgrade" | "downgrade" | "cancel";
}

export interface AccountBillingCurrent {
  id: string;
  plan_key: string;
  plan_name: string;
  managed_by: "stripe" | "prepaid" | "admin";
  renewal_mode?: "auto" | "manual" | "none";
  payment_method?: PaymentMethod;
  queued_cycles?: number;
  price_minor?: number;
  price?: number;
  interval?: string;
  interval_count?: number;
  status: string;
  cancel_at_period_end: boolean;
  period: AccountBillingPeriod;
  pending_change: AccountBillingPendingChange | null;
}

export interface AccountBillingFulfillment {
  state: "synced" | "pending" | "failed";
  desired_revision: number;
  applied_revision: number;
  since: string | null;
}

export interface AccountBillingPaymentIssue {
  status: "past_due" | "unpaid" | "incomplete";
  plan_key: string;
  plan_name: string;
}

export interface AccountBillingPaused {
  plan_key: string;
  plan_name: string;
}

export interface AccountBilling {
  account_status: "active" | "suspended";
  state: "none" | "active" | "trialing" | "past_due" | "unpaid" | "paused" | "incomplete" | "activating";
  catalog_revision: string;
  currency: string;
  current: AccountBillingCurrent | null;
  fulfillment: AccountBillingFulfillment | null;
  payment_issue: AccountBillingPaymentIssue | null;
  paused: AccountBillingPaused | null;
  allowed_actions: string[];
  has_billing_portal: boolean;
  pending_checkout?: PendingCheckout | null;
  checkout?: CheckoutProgress | null;
  dashboard_url?: string;
}

const TERMINAL_FAILED_CHECKOUT_STATES = new Set<CheckoutAttemptState>(["failed", "expired", "conflict", "compensated"]);

/** Evaluates whether a tracked checkout attempt has settled cleanly, ended terminally, or is still pending. */
export function checkoutOutcome(billing: AccountBilling | undefined, checkoutId: string): "settled" | "failed" | "pending" {
  if (!billing) return "pending";
  const failed = billing.fulfillment?.state === "failed" || billing.account_status === "suspended";
  const tracked = billing.checkout?.id === checkoutId ? billing.checkout : undefined;
  if (failed || (tracked && TERMINAL_FAILED_CHECKOUT_STATES.has(tracked.state))) return "failed";
  const pending = billing.state === "activating" || billing.fulfillment?.state === "pending";
  const revisionSynced =
    tracked?.fulfilled_revision == null || (billing.fulfillment?.applied_revision ?? 0) >= tracked.fulfilled_revision;
  if (tracked?.state === "fulfilled" && !pending && revisionSynced) return "settled";
  return "pending";
}

export interface QuotaBucket {
  id: string;
  kind: "included" | "credit" | "promotional" | "free_daily";
  unit: "usd_quota" | "hyper3d_milli_credit";
  units_per_usd?: number;
  units_per_credit?: number;
  total: number;
  used: number;
  reserved: number;
  available: number;
  total_usd?: number;
  used_usd?: number;
  reserved_usd?: number;
  remaining_usd?: number;
  total_credits?: number;
  used_credits?: number;
  remaining_credits?: number;
  resets_at: string | null;
  expires_at: string | null;
}

export interface AccountQuotas {
  revision: string;
  as_of: string;
  stale: boolean;
  buckets: QuotaBucket[];
}

/** Plan charges use the payment currency. Usage and credits are denominated in USD. */
export function billingMoney(amount: number, currency = "USD"): string {
  const code = currency.toUpperCase();
  const prefix = code === "USD" ? "$" : code === "CNY" ? "¥" : `${code} `;
  return `${prefix}${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;
}

/** Cloud returns one current plan bucket and one bucket per additional grant.
 * Available amounts already exclude reservations. Only the plan bucket resets.
 * A stale projection is useful for diagnostics but cannot establish spendable funds. */
export function usdQuotas(quotas?: AccountQuotas) {
  let included: { totalUsd: number; usedUsd: number; reservedUsd: number; remainingUsd: number; resetsAt: string | null } | undefined;
  let creditUsd = 0;
  let promotionalUsd = 0;
  for (const bucket of quotas?.stale ? [] : quotas?.buckets ?? []) {
    if (bucket.unit !== "usd_quota") continue;
    const perUsd = bucket.units_per_usd || 500_000;
    const remainingUsd = Math.max(0, bucket.remaining_usd ?? bucket.available / perUsd);
    if (bucket.kind === "credit") creditUsd += remainingUsd;
    if (bucket.kind === "promotional") promotionalUsd += remainingUsd;
    if (bucket.kind === "included" && !included) {
      included = {
        totalUsd: bucket.total_usd ?? bucket.total / perUsd,
        usedUsd: bucket.used_usd ?? bucket.used / perUsd,
        reservedUsd: bucket.reserved_usd ?? bucket.reserved / perUsd,
        remainingUsd,
        resetsAt: bucket.resets_at,
      };
    }
  }
  const extraUsd = creditUsd + promotionalUsd;
  const remainingUsd = included || extraUsd > 0 ? (included?.remainingUsd ?? 0) + extraUsd : undefined;
  return { included, creditUsd, promotionalUsd, extraUsd, remainingUsd };
}

export interface AccountPlanModel {
  id: string;
  name: string;
  vendor: string;
  multiplier: number;
  modalities: { input: string[]; output: string[] };
  endpoints: string[];
  routable: boolean;
  health: RelayModelHealth;
  pricing?: RelayModelPricing;
}

export interface AccountPlan {
  key: string;
  name: string;
  subtitle?: string;
  description: string;
  tagline?: string;
  badge?: string | null;
  sort_order: number;
  price_minor: number;
  price: number;
  currency: string;
  interval: string;
  interval_count: number;
  quota_usd: number;
  cloud_3d_daily_credits: number;
  available: boolean;
  purchase_options?: PurchaseOption[];
  models: AccountPlanModel[];
}

export interface FreeCloudModel {
  id: string;
  name: string;
  provider: string;
  capability: "3d";
  estimated_credits: number;
}

export interface FreeTierInfo {
  cloud_3d_daily_credits: number;
  models: FreeCloudModel[];
}

export interface CatalogWarning {
  code: string;
  message: string;
  model_id?: string;
  plan_key?: string;
}

export interface PlanChangePreview {
  kind: "upgrade" | "downgrade";
  current_plan_key: string;
  target_plan_key: string;
  target_plan_name: string;
  immediate_charge_minor: number;
  currency: string;
  effective_at: string;
  new_quota_usd: number;
  resets_cycle: boolean;
  /** Sent back with the change: Cloud applies only what was previewed. */
  quote_token: string;
}

export interface AccountCatalog {
  catalog_revision: string;
  health_revision: string;
  entitlement_revision: number;
  current_plan_key: string | null;
  models: RelayModel[];
}

/** Whether a relay model is a dedicated audio-generation model (audio-capable chat models stay in language/code). */
export function isDedicatedAudioRelayModel(endpoints: readonly string[] | undefined): boolean {
  return Boolean(endpoints && endpoints.length === 1 && endpoints[0] === "audio-generation");
}

/** Classifies an OhMyGame relay model for provider/account UI lists, matching the engine's catalog projection. */
export function relayModelKind(
  model: Pick<RelayModel, "id" | "billing_type" | "modalities" | "endpoints">,
  gateway?: RelayStateSnapshot,
): "language" | "image" | "video" | "3d" | "audio" {
  if (gateway?.media["3d"].includes(model.id) || model.billing_type === "free_daily_credits" || model.modalities.output.includes("3d")) return "3d";
  if (gateway?.media.image.includes(model.id) || model.modalities.output.includes("image") || model.endpoints.includes("image-generation")) return "image";
  if (
    gateway?.media.video.includes(model.id) ||
    model.modalities.output.includes("video") ||
    model.endpoints.includes("video-generation") ||
    model.endpoints.includes("openai-video")
  ) {
    return "video";
  }
  if (gateway?.media.audio.includes(model.id) || isDedicatedAudioRelayModel(model.endpoints)) return "audio";
  return "language";
}

/** A setting in `<home>/config.json` changed (`omg config set|unset`): names only the key, never its value. */
export interface ConfigChangedEvent {
  key: string;
}

/** Effective telemetry state shared by the engine with local and paired frontends. */
export interface TelemetryStatus {
  enabled: boolean;
  /** True when disabled by `OMG_NO_TELEMETRY` or `DO_NOT_TRACK`. */
  envDisabled?: boolean;
  configured: { analytics: boolean; crashes: boolean };
  /** Anonymous per-home device identifier; present only while telemetry is enabled and configured. */
  deviceId?: string;
  posthogKey?: string;
  posthogHost?: string;
  sentryDsn?: string;
}

/** A project's folder took a new name: `omg project rename`, or its first chat message named it. Absolute paths. */
/** The engine found a newer omg, downloaded one, or has none to offer any more. */
export interface UpdateChangedEvent {
  available?: string;
  downloaded?: string;
}

/** State of the engine's latest update check. */
export interface UpdateCheckStatus {
  state: "unknown" | "checking" | "checked" | "failed" | "disabled" | "source";
  checkedAt?: number;
  reason?: string;
}

/** Active download, verification, waiting, install, or restart phase for an update. */
export interface UpdateActivityStatus {
  phase: "downloading" | "verifying" | "waiting" | "installing" | "restarting";
  targetVersion: string;
  fraction?: number;
  waitingFor?: number;
  /** True when triggered silently by background auto-update rather than an explicit user action. */
  background?: boolean;
}

/** Persisted failure from a background auto-download or exit/installer update attempt. */
export interface UpdateFailureStatus {
  phase: "download" | "install";
  version?: string;
  reason: string;
  message: string;
  at: number;
}

/** Localized human-facing text with English as the required fallback. */
export type LocalizedText = {
  en: string;
  [locale: string]: string;
};

/** One structured release highlight (`title` + `body`) served by `omg release notes`. */
export interface ReleaseHighlight {
  title: LocalizedText;
  body: LocalizedText;
}

/** One release entry served by `omg release notes`. */
export interface ReleaseNoteEntry {
  version: string;
  date: string;
  highlights: LocalizedText[];
  highlightItems?: ReleaseHighlight[];
  notes?: string;
  notesZhCN?: string;
}

/** Result payload for `omg release notes`. */
export interface ReleaseNotesResult {
  currentVersion: string;
  installed: boolean;
  truncated: boolean;
  releases: ReleaseNoteEntry[];
}

export type ProviderAuthMethodType = "oauth" | "api_key";

export interface ProviderAuthMethod {
  type: ProviderAuthMethodType;
  label: string;
  signedInLabel?: string;
}

export type ProviderAuthPrompt =
  | { type: "select"; message: string; options: { id: string; label: string }[] }
  | { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string; optional?: boolean };

export type ProviderAuthNotification =
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; verificationUriComplete?: string; instructions?: string }
  | { type: "progress"; message: string }
  | { type: "info"; message: string; links?: { label: string; url: string }[] };

export type ProviderAuthEvent =
  | { operationId: string; provider: string; seq: number; type: "notification"; notification: ProviderAuthNotification }
  | { operationId: string; provider: string; seq: number; type: "prompt"; promptId: string; prompt: ProviderAuthPrompt }
  | { operationId: string; provider: string; seq: number; type: "completed" }
  | { operationId: string; provider: string; seq: number; type: "cancelled" }
  | { operationId: string; provider: string; seq: number; type: "error"; error: string };

/** Choices made in the pages on this computer changed (`omg ui set`): the new values, null for removed ones. */
export interface UiChangedEvent {
  values: Record<string, string | null>;
}

export interface ProjectRenamedEvent {
  from: string;
  to: string;
}

/** `project.plugins`: a project's starred plugins or open plugin panels changed. */
export interface ProjectPluginsEvent {
  project: string;
  plugins: string[];
}

/** `skills.changed`: installed or project-toggled Skills changed (`project` omitted for global changes). */
export interface SkillsChangedEvent {
  project?: string;
}

/** `job.finished`'s data: a job ended (succeeded, failed or cancelled), with the files it wrote when it succeeded. */
export interface JobFinishedEvent {
  id: string;
  entry: string;
  status: JobStatus;
  /** The folder it was called from, for project entries. */
  cwd?: string;
  subject?: string;
  /** Absolute paths. */
  files?: string[];
}

/** `chat.finished`'s data: a chat's agent ended its turn and waits for the next message. */
export interface ChatFinishedEvent {
  chat: string;
  project: string;
}

/** True when `hostname` addresses this computer directly (`127.0.0.1`, `localhost`, or `[::1]`). */
export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]";
}

/** The events plugin pages may subscribe to (`{ omg: "subscribe", events }`). */
export const PLUGIN_EVENTS = ["job.finished", "chat.finished", "process.changed", "secret.changed"] as const;
export type PluginEvent = (typeof PLUGIN_EVENTS)[number];

/**
 * `plugin.event`'s data: one of PLUGIN_EVENTS as plugin pages get it, worked out once by the engine. Project-scoped
 * events carry `project` (absolute path, with files relative to it); plugin-private events such as `process.changed`
 * and `secret.changed` also carry `plugin` so only that plugin's pages receive them.
 */
export interface PluginEventData {
  event: PluginEvent;
  /** The project's folder, absolute; omitted for global plugin events. */
  project?: string;
  /** Restricts delivery to pages belonging to this plugin. */
  plugin?: string;
  /** Event payload: job.finished (entry, status, subject?, files), chat.finished (chat), process.changed (id, program, status, pid?, exitCode?, signal?), secret.changed (key, configured). */
  data: Record<string, unknown>;
}

export interface EngineEvent {
  /** Increasing; resume a stream with `?since=<id>`. */
  id: number;
  type: EventType;
  at: string;
  data: unknown;
}

/** A chat with a coding agent (Claude Code, Codex) that the engine drives for a project. */
export interface ChatSummary {
  id: string;
  /** The project folder. */
  project: string;
  /** Which agent, e.g. `claude`. */
  agent: string;
  /** The agent's model for this chat, by the agent's own id (`chat_models`); the agent's default when absent. */
  model?: string;
  /** How hard its model thinks, one of the model's `efforts`; the agent's own when absent. A new model starts at its own. */
  effort?: string;
  /** Speed tier for its model (one of its `speeds`, or `"standard"`); the agent's own when absent. A new model starts at its own. */
  speed?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: ChatStatus;
  /** Auto (`chat_auto`): the agent's questions and spending are answered yes without asking; publishing still asks. */
  auto?: true;
  /** The chat's permission mode (`chat_mode`); absent means `"accept-edits"` (or `"auto"` when `auto` is true). */
  permission?: ChatPermissionMode;
  /** Messages waiting for the agent's turn to end, first to go first; absent when none wait. */
  queued?: ChatQueued[];
  /** When it was archived: out of the list until brought back (`chat_archive --restore`, or a message sent to it). */
  archivedAt?: string;
  /** A plugin page's own chat (`<plugin>/<page>`), out of the project's list. */
  panel?: string;
  /** Parent chat that delegated this worker chat (`chat_delegate`), when any. */
  parent?: ChatParentRef;
}

/** Durable parent attribution on a delegated worker chat (`chat_delegate`). */
export interface ChatParentRef {
  project: string;
  chat: string;
  agent?: string;
  projectName?: string;
}

/** How `chat_send` delivers a message while the agent is busy: wait for next turn, steer mid-turn safely, or interrupt the active turn. */
export type ChatDelivery = "queue" | "steer" | "interrupt";
/** How `chat_send_now` promotes a queued message: non-destructive mid-turn steer, or stop & send next. */
export type ChatImmediateDelivery = Exclude<ChatDelivery, "queue">;

/** A message sent while the agent was busy: it goes when the turn ends, unless taken out first. */
export interface ChatQueued {
  /** `q1`, `q2`…: what `chat_unqueue` and `chat_send_now` take. */
  id: string;
  text: string;
  /** Pictures going with it, relative to the project. */
  images?: string[];
  /** Other files going with it, relative to the project. */
  files?: string[];
  /** Folders going with it, not copied: relative to the project when inside it, else absolute. */
  folders?: string[];
  /** Optional agent/model/effort/speed overrides carried by this queued turn (`"default"` resets to the agent's own). */
  agent?: string;
  model?: string;
  effort?: string;
  speed?: string;
  /** True when this queued turn runs in plan mode. */
  plan?: true;
  /** True when this queued turn asks to save a Skill. */
  skill?: true;
  at: string;
}

/**
 * Whether a message's own fields allow mid-turn steering into an active turn running `activeAgent`.
 * Slash commands, plan mode, Skill saving, and agent/model/effort/speed overrides always require their own turn.
 */
export function canSteerMessage(
  activeAgent: string,
  message: {
    text: string;
    plan?: boolean;
    skill?: boolean;
    agent?: string;
    model?: string;
    effort?: string;
    speed?: string;
  },
): boolean {
  return (
    !/^\s*\//.test(message.text) &&
    !message.plan &&
    !message.skill &&
    !message.model &&
    !message.effort &&
    !message.speed &&
    !(message.agent && message.agent !== activeAgent)
  );
}

/**
 * Projected agent/model/effort/speed overrides for a queued item at `index` relative to the running `active` config.
 * Only fields that differ from `active` are returned so promoting `queued[index]` ahead of earlier queued items
 * preserves its intended config and never falsely steers into a mismatched active turn.
 */
export function queuedEffectiveOverrides(
  active: { agent: string; model?: string | null; effort?: string | null; speed?: string | null },
  queued: readonly Pick<ChatQueued, "agent" | "model" | "effort" | "speed">[],
  index: number,
): { agent?: string; model?: string; effort?: string; speed?: string } {
  const projected = effectiveChatConfig(active, queued.slice(0, index + 1));
  const activeModel = active.model ?? undefined;
  const activeEffort = active.effort ?? undefined;
  const activeSpeed = active.speed ?? undefined;
  const agentChanged = projected.agent !== active.agent;
  const modelChanged = agentChanged || projected.model !== activeModel;
  return {
    ...(agentChanged ? { agent: projected.agent } : {}),
    ...(modelChanged && projected.model ? { model: projected.model } : {}),
    ...(projected.effort !== activeEffort ? { effort: projected.effort ?? "default" } : {}),
    ...(projected.speed !== activeSpeed ? { speed: projected.speed ?? "default" } : {}),
  };
}

/** Projects queued agent/model/effort/speed overrides onto a chat's active config, matching the engine's `#turn` rules. */
export function effectiveChatConfig(
  base: { agent: string; model?: string | null; effort?: string | null; speed?: string | null },
  queued?: readonly Pick<ChatQueued, "agent" | "model" | "effort" | "speed">[],
): { agent: string; model?: string; effort?: string; speed?: string } {
  let agent = base.agent;
  let model = base.model ?? undefined;
  let effort = base.effort ?? undefined;
  let speed = base.speed ?? undefined;
  if (queued?.length) {
    for (const item of queued) {
      if (item.agent && item.agent !== agent) {
        agent = item.agent;
        model = undefined;
        effort = undefined;
        speed = undefined;
      }
      if (item.model && item.model !== model) {
        model = item.model;
        if (item.effort === undefined) effort = undefined;
        if (item.speed === undefined) speed = undefined;
      }
      if (item.effort !== undefined) effort = item.effort === "default" ? undefined : item.effort;
      if (item.speed !== undefined) speed = item.speed === "default" ? undefined : item.speed;
    }
  }
  return {
    agent,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(speed !== undefined ? { speed } : {}),
  };
}

/**
 * One window of an agent's subscription limit, as the agent reports it (`chat_limits`): `id` is `<bucket>/<window>`
 * (`claude/five_hour`, `codex/primary`), how much is used, how long the window is, and when it resets (Unix seconds).
 */
export interface AgentLimit {
  id: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: number;
}

/** A selectable speed tier offered by a model (e.g. Codex `priority`/`ultrafast`, Claude Code `fast`). */
export interface ChatModelSpeed {
  id: string;
  label: string;
  description?: string;
}

/** A model an agent offers, as `chat_models` lists them. */
export interface ChatModel {
  /** The agent's own id for it, e.g. `sonnet` or `gpt-6.2-sol`. */
  id: string;
  title: string;
  description?: string;
  /** The one the agent uses when none is chosen. */
  default?: boolean;
  /** How hard it can think, in the agent's words from least to most (`low`, `high`, Pi's `off`…); absent when there is no choice. */
  efforts?: string[];
  /** The level it thinks at when none is chosen, when the agent says. */
  defaultEffort?: string;
  /** Optional speed tiers offered by this model; absent when there is no choice. */
  speeds?: ChatModelSpeed[];
  /** The speed tier it runs at when none is chosen, when the agent says. */
  defaultSpeed?: string;
  /** Optional OhMyGame relay multiplier (e.g. `1`, `1.5`, `0.5`). */
  multiplier?: number;
  /** Optional live route health for OhMyGame relay models. */
  health?: RelayModelHealth;
  /** Whether the OhMyGame relay model is currently routable. */
  routable?: boolean;
  /** Upstream model vendor name (e.g. `Anthropic`, `OpenAI`). */
  vendor?: string;
}

/**
 * A `/` command a chat's agent runs when a message starts with it: its Skills, the person's own commands, and the
 * few built-in ones that work outside its terminal. `name` is what follows the `/`.
 */
export interface ChatCommand {
  name: string;
  description?: string;
  /** What to write after it, as the agent says, e.g. `[instructions]`. */
  argument?: string;
}

/** `waiting`: a confirm item needs an answer. `off`: no agent process right now; the next message starts one. */
export type ChatStatus = "off" | "idle" | "working" | "waiting";
export type ChatAnswer = "yes" | "always" | "no";
/** Unified permission modes mapped onto each agent's native permission / sandbox system. */
export const CHAT_PERMISSION_MODES = ["ask", "accept-edits", "auto", "bypass"] as const;
export type ChatPermissionMode = (typeof CHAT_PERMISSION_MODES)[number];
/** Default permission mode for new chats when neither `chat.permission` nor `chat.auto=off` overrides it. */
export const DEFAULT_CHAT_PERMISSION: ChatPermissionMode = "auto";

/**
 * A question an agent asks the person (Claude Code's `AskUserQuestion`, Codex's `requestUserInput`). `header`: a short
 * label for it. `multiple`: several options may be picked. `other`: the person may write an answer of their own; a
 * question without options takes only that.
 */
export interface ChatQuestion {
  id: string;
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiple?: boolean;
  other: boolean;
}

/** One step of an agent's to-do list. */
export interface ChatTodo {
  text: string;
  status: "pending" | "running" | "done";
}

/** The person's answers to a questions item, by question id: the options' labels picked, or what they wrote. */
export type ChatQuestionAnswers = Record<string, string[]>;

/** Durable delegated worker reference persisted on `ChatHelperMeta` when a helper tracks an OhMyGame worker chat. */
export interface ChatDelegateRef {
  project: string;
  chat: string;
  agent: string;
  model?: string;
  effort?: string;
  jobId?: string;
  projectName?: string;
}

/** Durable helper metadata persisted on `ChatStep` when `action === "helper"`. */
export interface ChatHelperMeta {
  /** `"tracked"` reports real start and completion; `"launch"` only confirms asynchronous dispatch (e.g. ACP `invoke_subagent`). */
  mode: "tracked" | "launch";
  /** Optional helper role or type label (e.g. `explore`, `reviewer`, `agentPath` leaf). */
  role?: string;
  /** Confirmed terminal outcome; `"unknown"` means the parent turn ended before the helper reported completion. */
  outcome?: "completed" | "failed" | "interrupted" | "unknown";
  /** Total inner tool calls observed while this helper ran, when reported by the driver. */
  steps?: number;
  /** ISO timestamp when this helper reached its terminal state. */
  finishedAt?: string;
  /** Present when this helper tracks an OhMyGame delegated child chat (`chat_delegate`). */
  delegate?: ChatDelegateRef;
}

/** One bounded recent inner action observed inside a running helper. */
export interface ChatHelperStep {
  title: string;
  status: "running" | "done" | "failed";
  step?: ChatStep;
}

/** Ephemeral live progress for an active helper step: streamed over `chat.helper` and overlaid by `chat_show`, never persisted to `.jsonl`. */
export interface ChatHelperProgress {
  state: "starting" | "running" | "waiting" | "unknown";
  /** Structured current inner action, for UIs to localize with `stepLine`. */
  activity?: ChatStep;
  /** Human-readable fallback for `activity` when no structured `ChatStep` applies. */
  activityTitle?: string;
  /** Total inner steps observed so far. */
  steps?: number;
  /** Bounded recent inner actions (newest last). */
  recent?: ChatHelperStep[];
  /** ISO timestamp of the latest observed helper activity. */
  lastActivityAt?: string;
}

/**
 * What a tool call (or a question about one) does, for a page to say in its own language; `title` says it in English.
 * `target`: the command line for command; the file for read, edit, write and list; the pattern for search; the query
 * for web_search; the URL for web_fetch; the request for helper. mcp: `server` and its tool's `name` (one of the
 * engine's entries when `server` is "ohmygame"). other: the tool's `name`.
 */
export interface ChatStep {
  /** Only for a standalone CLI or MCP wait, so a viewer may fold it into the referenced steps. */
  waitForJobs?: string[];
  action: "command" | "read" | "edit" | "write" | "list" | "search" | "web_search" | "web_fetch" | "todo" | "helper" | "mcp" | "other";
  target?: string;
  server?: string;
  name?: string;
  /** Durable helper lifecycle metadata when `action === "helper"`. */
  helper?: ChatHelperMeta;
}

/** One thing in a chat. Items keep their id when they change (a tool finishing, a confirm answered). */
export type ChatItem = { id: string; at: string } & (
  /**
   * `images`: pictures sent with it, project-relative, in the chat's own folder (`GET /v1/files` serves them).
   * `files`: other files sent with it (documents, ZIPs, sounds…), the same way but not served; the agent got their paths.
   * `folders`: folders sent with it, not copied: project-relative when inside the project, else absolute.
   * `canvas`: the canvas board the person had open, and how many of its nodes were selected; the agent was told which.
   * `elements`: what the person picked in the game preview, as the chat names each (`<button> "Start"`); the agent was
   * told where they are. `skill`: the person asked for what the chat worked out to be saved as a Skill. `plan`: sent
   * in plan mode: the agent plans and changes nothing (`chat_send --plan`). `steered`: sent into the turn running
   * (`chat_send_now`), which carries on.
   */
  | { kind: "user"; text: string; images?: string[]; files?: string[]; folders?: string[]; canvas?: { name: string; selected: number }; elements?: string[]; skill?: true; style?: true; document?: string; plan?: true; steered?: true }
  | { kind: "agent"; text: string }
  /**
   * A step the agent took. `detail`: what it returned, shortened. `files`: the project's pictures, models, sounds and
   * videos it named once done (what an entry made, a picture the agent read), project-relative, at most 8.
   * `generation`: the matched job whose lifecycle determines this step's status, even after the shell returns.
   */
  | { kind: "tool"; title: string; detail?: string; status: "running" | "done" | "failed"; step?: ChatStep; files?: string[]; generation?: { jobId: string; entry: string; error?: Pick<ErrorBody, "code" | "provider"> }; helperProgress?: ChatHelperProgress }
  /** The agent, or an entry it called, needs a yes; answer with `chat_answer`. `always` offers "always allow". `answeredAt`: when it was resolved. */
  | { kind: "confirm"; title: string; detail?: string; always: boolean; answer?: ChatAnswer; answeredAt?: string; step?: ChatStep }
  /**
   * The agent asks the person one or more questions with choices and waits; answer with `chat_answer` (`answers`, or
   * `skip`). Once answered it has `answers`, or `skipped` when the person skipped them or the turn ended first.
   * `answerAt`: when each question's recommended option is picked by itself (the chat.answerAfter setting); `auto`:
   * it was; `answeredAt`: when it was resolved; `async`: the agent keeps working while the prompt stays open.
   */
  | { kind: "questions"; questions: ChatQuestion[]; answers?: ChatQuestionAnswers; skipped?: true; answerAt?: string; answeredAt?: string; auto?: true; async?: true }
  /** The plan the agent proposed in plan mode (Markdown), for the person to read and then have it carried out. */
  | { kind: "plan"; text: string }
  /** The agent's to-do list for the turn, as it last updated it (one item a turn). */
  | { kind: "todos"; todos: ChatTodo[] }
  /** A Skill a turn asked to save one wrote in the project's .agents/skills, after it; `updated`: it was there before. */
  | { kind: "skill"; name: string; description: string; updated: boolean }
  /**
   * Said by the engine: stopped, the agent quit, an error. `about` says which, for a page to word and offer what fits:
   * `stopped` (the person stopped the turn), `error`, `limit` (at a usage limit; `resets`: when it can go on),
   * `signedOut` or `retrying` (transient: the agent's request to its model failed and it tries again by itself; `text`
   * is its words, changed in place for each try, never persisted to the chat file, and cleared with `text: ""` once the
   * turn recovers or ends). Absent in chats from before it was said.
   */
  | { kind: "note"; text: string; about?: "stopped" | "error" | "limit" | "signedOut" | "retrying"; resets?: string; diagnostics?: ChatErrorDiagnostics }
  /**
   * The project files a turn changed, after it (at most 200 listed; `count` is all). `chat_undo` with this item's id
   * puts them back and sets `undone`; `chat_redo` puts the turn's versions again. `kept`: files edited since that the
   * last undo or redo left as they were.
   */
  /** `added`, `removed`: the turn's lines, over its text files; absent in chats from before they were counted. */
  | {
      kind: "changes";
      checkpoint: string;
      files: {
        path: string;
        change: "added" | "modified" | "removed" | "renamed";
        /** Previous path when `change === "renamed"`. */
        from?: string;
        added?: number;
        removed?: number;
        binary?: true;
        large?: true;
        bytes?: { before?: number; after?: number };
      }[];
      count: number;
      added?: number;
      removed?: number;
      undone?: boolean;
      kept?: number;
    }
  /**
   * What a turn spent, as its agent reported it, after the turn; a turn the agent reported nothing for has none.
   * `agent`: which agent ran the turn (absent in older chats, which fall back to the chat's agent);
   * `model`: the model the chat had picked, by the agent's id; absent for the agent's default and in older chats.
   * `inherited`: copied from a parent chat on `chat_branch`; kept for per-chat display, skipped by global `usage_stats`.
   */
  | { kind: "usage"; usage: ChatUsage; agent?: string; model?: string; inherited?: true }
  /**
   * The chat went back to before user item `from` (`chat_edit`): the items from `from` up to this one are folded, kept
   * to read but no longer the conversation, and their file changes were undone. `edited`: the message was changed;
   * else it was sent again as it was.
   */
  | { kind: "rewound"; from: string; edited: boolean }
  /**
   * From here the chat's messages go to `agent` (a name in `omg chat agents`), not `from` (`chat_send --agent`). Each agent
   * keeps its own session: one the chat had before carries on, told what happened since it left.
   */
  | { kind: "switched"; agent: string; from: string }
);

/** Bounded, secret-free diagnostic metadata attached to failed turn notes. */
export interface ChatErrorDiagnostics {
  status?: number;
  provider?: string;
  model?: string;
  requestId?: string;
  proxy?: string;
  retries?: number;
  code?: string;
  detail?: string;
  meta?: {
    quotaTotalUsd?: number;
    quotaUsedUsd?: number;
    quotaResetsAt?: string;
    retryAfterSeconds?: number;
    planKey?: string;
  };
}

/**
 * Tokens a turn used, as the agent counts them: `input` read fresh, `cacheRead` read from its prompt cache,
 * `cacheWrite` written to it, `output` written (reasoning included). `costUsd`: the agent's own figure at API prices
 * (Claude Code reports one; a subscription isn't charged it).
 */
export interface ChatUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd?: number;
  /** How full the model's context was at the turn's last request: its tokens, and the model's window. */
  context?: { used: number; window: number };
}

/** `chat.status`'s data. */
export interface ChatStatusEvent {
  chat: string;
  project: string;
  status: ChatStatus;
}
/** `chat.item`'s data: an item added or changed. */
export interface ChatItemEvent {
  chat: string;
  project: string;
  item: ChatItem;
}
/** `chat.queue`'s data: the chat's queue as it is now. */
/**
 * A message set to go later (`chat_later`): `l…` ids. `missed`: it came due while the engine was stopped, and waits for
 * the person to send or remove it. `afterLimit`: set for when the agent's usage limit resets.
 */
export interface ChatLater {
  id: string;
  text: string;
  at: string;
  missed?: boolean;
  afterLimit?: boolean;
}
/** `chat.changed`'s data: a chat was created, renamed, updated (mode, agent, model, effort, or speed), archived/restored, or deleted. */
export interface ChatChangedEvent {
  chat: string;
  project: string;
  summary?: ChatSummary;
  deleted?: true;
}
/** `chat.later`'s data: the chat's scheduled messages as they are now. */
export interface ChatLaterEvent {
  chat: string;
  project: string;
  later: ChatLater[];
}
export interface ChatQueueEvent {
  chat: string;
  project: string;
  queued: ChatQueued[];
}
/** `chat.delta`'s data: more text for an agent item still being written. */
export interface ChatDeltaEvent {
  chat: string;
  project: string;
  item: string;
  /** Where `text` starts in the item's text: a client that already has more (it read the chat meanwhile) skips what it has. */
  offset: number;
  text: string;
}
/** `chat.helper`'s data: ephemeral live progress for a running helper tool item (`null` clears it). */
export interface ChatHelperEvent {
  chat: string;
  project: string;
  item: string;
  progress: ChatHelperProgress | null;
}

/**
 * A project's canvas as `canvas_board` reads it from OhMyGame's canvas files. Nodes and
 * edges are as the board file has them; the node kinds and their data are OhMyGame's, so they stay loosely typed.
 */
export interface CanvasBoardData {
  boards: { id: string; name: string }[];
  /** The board asked for, or the first; absent when there is none. */
  board?: { id: string; name: string; nodes: CanvasNode[]; edges: CanvasEdge[] };
  /** The files the board's nodes made (their current versions), by asset id; `missing` when the file isn't in the project any more (the record stays, so an undo that puts it back shows it again). */
  assets: Record<string, { path: string; name: string; bytes?: number; mtimeMs?: number; width?: number; height?: number; missing?: true }>;
  /** Each node's latest generation. */
  runs: Record<string, { status: "running" | "succeeded" | "failed" | "cancelled"; error?: string; errorCode?: string; errorMeta?: ChatErrorDiagnostics["meta"]; at: string; jobId?: string; by?: "agent" }>;
  /** Each node's versions: what its successful runs made, oldest first. Showing another sets the node's `data.assetId`. */
  versions: Record<string, { assetId: string; at: string; by?: "agent" }[]>;
  /** The board's document nodes' files, by project-relative path: their Markdown (truncated when very long) or `missing` when the file is gone. */
  documents: Record<string, { markdown?: string; truncated?: boolean; missing?: true }>;
  /** The game's main design document's project-relative path (`design` in ohmygame.json), when set and present. */
  mainDocument?: string;
  /** The board's table nodes' tables, by table id (.ohmygame/canvas/tables/<id>.json); a file that can't be read is left out and said in `issues`. */
  tables: Record<string, CanvasTable>;
  /** The board's file nodes' files and folders, by project path: a file's bytes and mtime, how many things a folder holds, or missing. */
  files: Record<string, { bytes?: number; mtimeMs?: number; items?: number; missing?: true }>;
  /** Files that couldn't be read, said for a person. What could be read is still there. */
  issues: string[];
}
export type CanvasCell = string | number | boolean | null;
/** A table as the OhMyGame app keeps it: columns and rows with ids, each row's cells by column id. */
export interface CanvasTable {
  version: 1;
  id: string;
  title: string;
  columns: { id: string; title: string; type: "text" | "number" | "boolean"; width?: number }[];
  rows: { id: string; cells: Record<string, CanvasCell> }[];
}
export interface CanvasNode {
  id: string;
  /** image, video, audio, model-3d, animate-3d, text, document, table, file, group, plugin… */
  type: string;
  position: { x: number; y: number };
  width?: number;
  height?: number;
  parentId?: string;
  title?: string;
  description?: string;
  data: Record<string, unknown>;
}
/** `target` reads `source`. */
export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
}
/** `canvas.changed`'s data: a project's canvas files changed; read it again. `board` when one board's file did. */
export interface CanvasChangedEvent {
  project: string;
  board?: string;
}

/** Written by a running engine; readable only by its user. */
export interface Endpoint {
  protocolVersion: number;
  url: string;
  token: string;
  pid: number;
  startedAt: string;
}

/** HTTP status for each response kind; the body is always the envelope. */
export const HTTP_STATUS = {
  result: 200,
  job: 202,
  confirm: 428,
  invalid_input: 400,
  unauthorized: 401,
  auth_required: 401,
  not_found: 404,
  conflict: 409,
  cancelled: 409,
  failed: 500,
  unavailable: 503,
} as const;

/** Header carrying the caller's working folder, percent-encoded UTF-8. */
export const CWD_HEADER = "x-omg-cwd";
/** Names the chat a coding agent runs in (its `OMG_CHAT`): execution of paid, public and previewed calls follows the chat's approval rules. */
export const CHAT_HEADER = "x-omg-chat";
/**
 * Names the plugin page a call comes from (`<plugin>/<page>`): the engine holds it to what that plugin may call and
 * asks the person, through a preview, before what it must; its chats are its own.
 */
export const PAGE_HEADER = "x-omg-page";
/** Names the outside MCP client `omg mcp` serves (its `clientInfo.name`), percent-encoded: Settings › MCP Server lists them. */
export const MCP_CLIENT_HEADER = "x-omg-mcp-client";
/** Set to `"1"` when the caller set `OMG_NO_BROWSER=1` so an already-running engine skips launching the host browser. */
export const NO_BROWSER_HEADER = "x-omg-no-browser";
/** Sent by a signed-in browser (cookie, no token) on every request; required on those that change things. */
export const WEB_HEADER = "x-omg-web";
/** On `GET /v1/events`: this run of the engine (event ids start again at 1 in the next), the oldest event id it still
 * keeps, and the latest event id published when the stream opened (so a client can tell replay apart from live events). */
export const EVENTS_BOOT_HEADER = "x-omg-boot";
export const EVENTS_OLDEST_HEADER = "x-omg-oldest";
export const EVENTS_LATEST_HEADER = "x-omg-latest";
/** On engine HTTP responses: `"local"` on the main host listener (may run `localOnly` entries), `"lan"` on the paired-device listener. */
export const ACCESS_SCOPE_HEADER = "x-omg-access";

/** Files under the engine's home (`OMG_HOME`, or `~/.ohmygame`). */
export const ENDPOINT_FILE = "run/endpoint.json";
export const LOCK_FILE = "run/engine.lock";
export const CATALOG_FILE = "catalog.json";

/** Curated 58 semantic `<omg-icon>` names shipped by `@ohmygame/plugin-ui` v1 (single source of truth for SDK, lint, and Skill). */
export const PLUGIN_UI_ICONS = [
  // Basic actions (6)
  "plus",
  "minus",
  "x",
  "check",
  "more",
  "search",
  // Navigation (7)
  "chevron-down",
  "chevron-up",
  "chevron-left",
  "chevron-right",
  "arrow-left",
  "arrow-right",
  "swap",
  // Editing (8)
  "refresh",
  "reset",
  "undo",
  "redo",
  "copy",
  "duplicate",
  "trash",
  "pencil",
  // Files and integration (9)
  "folder-open",
  "file-plus",
  "save",
  "import",
  "download",
  "upload",
  "external-link",
  "paperclip",
  "message-circle",
  // Creative tools (11)
  "image",
  "camera",
  "pointer",
  "hand",
  "move",
  "grip-vertical",
  "brush",
  "palette",
  "scissors",
  "layers",
  "grid-lines",
  // View controls (8)
  "eye",
  "eye-off",
  "grid",
  "list",
  "maximize",
  "minimize",
  "sliders",
  "settings",
  // Playback (6)
  "play",
  "pause",
  "stop",
  "repeat",
  "volume",
  "mute",
  // Feedback (3)
  "info",
  "warning",
  "help",
] as const;

export type PluginUiIconName = (typeof PLUGIN_UI_ICONS)[number];

/** Default viewport sizes for each plugin page `place` (matched by Home cards, Settings, Project dock, Sidebar, and `omg plugin shot`). */
export const PLUGIN_PAGE_VIEWPORTS = {
  home: { width: 480, height: 220 },
  settings: { width: 720, height: 420 },
  project: { width: 480, height: 720 },
  sidebar: { width: 1040, height: 720 },
} as const;

/** Minimum allowed CSS viewport height for `omg plugin shot`. */
export const PLUGIN_PAGE_HEIGHT_MIN = 200;

/** Curated 58 semantic `<omg-icon>` names shipped by `@ohmygame/plugin-ui` v1 (verified by `scripts/plugin-ui-contract.ts --check`). */
export const PLUGIN_UI_ICONS = [
  // Basic actions (6)
  "plus",
  "minus",
  "x",
  "check",
  "more",
  "search",
  // Navigation (7)
  "chevron-down",
  "chevron-up",
  "chevron-left",
  "chevron-right",
  "arrow-left",
  "arrow-right",
  "swap",
  // Editing (8)
  "refresh",
  "reset",
  "undo",
  "redo",
  "copy",
  "duplicate",
  "trash",
  "pencil",
  // Files and integration (9)
  "folder-open",
  "file-plus",
  "save",
  "import",
  "download",
  "upload",
  "external-link",
  "paperclip",
  "message-circle",
  // Creative tools (11)
  "image",
  "camera",
  "pointer",
  "hand",
  "move",
  "grip-vertical",
  "brush",
  "palette",
  "scissors",
  "layers",
  "grid-lines",
  // View controls (8)
  "eye",
  "eye-off",
  "grid",
  "list",
  "maximize",
  "minimize",
  "sliders",
  "settings",
  // Playback (6)
  "play",
  "pause",
  "stop",
  "repeat",
  "volume",
  "mute",
  // Feedback (3)
  "info",
  "warning",
  "help",
] as const;

export type PluginUiIconName = (typeof PLUGIN_UI_ICONS)[number];

/** One runtime diagnostic recorded for a plugin (`plugin_logs`, `plugin.logs`). */
export interface PluginDiagnostic {
  at: string;
  level: "info" | "error";
  text: string;
  revision?: number;
  page?: string;
  instance?: string;
  entry?: string;
  source?: "process" | "page" | "call" | "file" | "store" | "load";
  occurrences?: number;
}

/** `plugin.logs`: a diagnostic entry was recorded for a plugin or its log buffer was cleared. */
export interface PluginLogsEvent {
  plugin: string;
  revision: number;
  errorCount: number;
  historicalErrorCount: number;
  cleared?: true;
  entry?: PluginDiagnostic;
}

/** Active test project target (`<studio>/sandbox/`) backing a Plugin Studio's previews, commands, and `plugin_shot`. */
export interface PluginLabTarget {
  root: string;
  mode: "fixture" | "empty" | "copy";
  revision: number;
  source?: string;
  files: number;
  hasGame: boolean;
}

/** `plugin.changed`: a plugin was installed, removed, enabled/disabled, or reloaded (`omg plugin dev`). */
export interface PluginChangedEvent {
  name?: string;
  version?: string;
  /** What didn't load, as `omg plugin list` says. */
  problems?: string[];
  /** Monotonic per-plugin runtime revision incremented on each reload. */
  revision?: number;
  scope?: "studio" | "global";
  /** Canonical Plugin Studio root when `scope === "studio"`. */
  studio?: string;
  /** Granular facets that changed on reload so chats and UI only refresh what actually moved. */
  changed?: {
    pages?: boolean;
    entries?: boolean;
    skills?: boolean;
    agents?: boolean;
    metadata?: boolean;
  };
  installed?: boolean;
  removed?: boolean;
  enabled?: boolean;
  startup?: boolean;
  agents?: string[];
}

/** `preview.changed`: runnable game files of a previewed project changed (excluding non-game docs, metadata, and engine/build folders), a moment after the last. */
export interface PreviewChangedEvent {
  project: string;
  /** Up to 20, relative to the project. */
  files: string[];
}

/** `project.changed`: project files or media assets under `.ohmygame/media/` changed, a moment after the last write. */
export interface ProjectChangedEvent {
  project: string;
  /** Up to 20, relative to the project. */
  files: string[];
  /** Set when more than 20 files changed in the batch and the rest were omitted. */
  truncated?: true;
}

/**
 * A project's default icon library, as OhMyGame's: a project without a picture of its own shows one of these on one
 * of `PROJECT_TONES` backgrounds, its choice (`"symbol"` in ohmygame.json, `omg project icon --symbol`) or one picked
 * from its name. Keep the order: projects that haven't chosen keep theirs.
 */
export const PROJECT_SYMBOLS = [
  "planet", "leaf", "ghost", "compass", "cat", "rocket", "cup", "gamepad",
  "moon", "balloon", "book", "palette", "cloud-sun", "crown", "music", "box",
  "camera", "star", "ufo", "sun", "lightbulb", "umbrella", "globe", "fire",
] as const;
export type ProjectSymbol = (typeof PROJECT_SYMBOLS)[number];
/** How many backgrounds the library has. */
export const PROJECT_TONES = 4;
/** Default placeholder display title seeded into ohmygame.json on auto-named new projects. */
export const UNTITLED_PROJECT = "Untitled Project";

/** The symbol and tone a project shows: what it chose, else one picked from its name (FNV-1a, as OhMyGame's from its id). */
export function projectSymbol(name: string, chosen?: { icon?: string; tone?: number }): { icon: ProjectSymbol; tone: number } {
  let hash = 2166136261;
  for (const character of name) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619) >>> 0;
  const icon = PROJECT_SYMBOLS.find((symbol) => symbol === chosen?.icon);
  const tone = chosen?.tone;
  return {
    icon: icon ?? PROJECT_SYMBOLS[hash % PROJECT_SYMBOLS.length]!,
    tone: Number.isInteger(tone) && tone! >= 0 && tone! < PROJECT_TONES ? tone! : (hash >>> 16) % PROJECT_TONES,
  };
}

/** True when `value` is a strict SemVer release string (no leading `v`, no leading zeroes on numeric identifiers). */
export function isReleaseVersion(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(
      value,
    );
  return match !== null && (match[4] ?? "").split(".").every((part) => !/^0\d+$/.test(part));
}

/** Compares two semver strings (`1` when `a > b`, `-1` when `a < b`, `0` when equal); pre-releases come before releases. */
export function compareVersion(a: string, b: string): number {
  const parse = (version: string) => {
    const trimmed = version.trim().replace(/^v/, "");
    const plus = trimmed.indexOf("+");
    const clean = plus === -1 ? trimmed : trimmed.slice(0, plus);
    const dash = clean.indexOf("-");
    const main = dash === -1 ? clean : clean.slice(0, dash);
    const pre = dash === -1 ? undefined : clean.slice(dash + 1);
    return { parts: main.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
  };
  const one = parse(a);
  const other = parse(b);
  for (let index = 0; index < Math.max(one.parts.length, other.parts.length); index++) {
    const difference = (one.parts[index] ?? 0) - (other.parts[index] ?? 0);
    if (difference) return difference > 0 ? 1 : -1;
  }
  if (one.pre === other.pre) return 0;
  if (one.pre === undefined) return 1;
  if (other.pre === undefined) return -1;
  const mine = one.pre.split(".");
  const theirs = other.pre.split(".");
  for (let index = 0; index < Math.min(mine.length, theirs.length); index++) {
    const [left = "", right = ""] = [mine[index], theirs[index]];
    if (left === right) continue;
    const [x, y] = [/^\d+$/.test(left) ? Number(left) : undefined, /^\d+$/.test(right) ? Number(right) : undefined];
    if (x !== undefined && y !== undefined) return x > y ? 1 : -1;
    if (x !== undefined || y !== undefined) return y !== undefined ? 1 : -1;
    return left > right ? 1 : -1;
  }
  return mine.length === theirs.length ? 0 : mine.length > theirs.length ? 1 : -1;
}

/** Standard Skills marketplace categories (matching `skills.ohmygame.ai` v2 and Discover's 4 discipline groups). */
export const SKILL_CATEGORIES: readonly { id: string; name: LocalizedText }[] = [
  { id: "genres", name: { en: "Genres", "zh-CN": "玩法类型" } },
  { id: "art-style", name: { en: "Art style", "zh-CN": "美术风格" } },
  { id: "assets", name: { en: "Assets", "zh-CN": "资产制作" } },
  { id: "engines", name: { en: "Engines & frameworks", "zh-CN": "引擎与框架" } },
  { id: "feel", name: { en: "Feel & systems", "zh-CN": "手感与系统" } },
  { id: "levels", name: { en: "Levels & balance", "zh-CN": "关卡与数值" } },
  { id: "story", name: { en: "Story & worlds", "zh-CN": "剧情与世界观" } },
  { id: "testing", name: { en: "Testing", "zh-CN": "测试" } },
  { id: "publishing", name: { en: "Publishing", "zh-CN": "发布" } },
];
export const SKILL_CATEGORY_IDS: readonly string[] = SKILL_CATEGORIES.map((category) => category.id);

/** BCP-47-style locale tag accepted on Skill `metadata.ohmygame-*` keys and `README.<locale>.md` filenames. */
export const SKILL_LOCALE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const SKILL_README_FILE = /^readme(?:\.([^/\\]+))?\.md$/i;

/** Returns the locale tag of a top-level localized Skill README (`README.zh-CN.md` → `"zh-CN"`), or undefined otherwise. */
export function skillReadmeLocale(file: string): string | undefined {
  if (file.includes("/") || file.includes("\\")) return undefined;
  const match = SKILL_README_FILE.exec(file);
  if (!match?.[1] || !SKILL_LOCALE_TAG.test(match[1])) return undefined;
  return match[1];
}

/** True for top-level `README.md` or valid localized `README.<locale>.md` files inside a Skill folder. */
export function isSkillReadmeFile(file: string): boolean {
  if (file.includes("/") || file.includes("\\")) return false;
  return file.toLowerCase() === "readme.md" || skillReadmeLocale(file) !== undefined;
}

const compareAsciiLower = (left: string, right: string): number => {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a < b ? -1 : a > b ? 1 : left < right ? -1 : left > right ? 1 : 0;
};

/** Orders `(locale, value)` entries matching `locale`: exact → neutral base → sorted regional siblings. */
function rankByLocale<T>(items: readonly { locale: string; value: T }[], locale?: string): { locale: string; value: T }[] {
  const wanted = locale?.trim().toLowerCase();
  if (!wanted || !items.length) return [];
  const ordered: { locale: string; value: T }[] = [];
  const seen = new Set<T>();
  const push = (entry: { locale: string; value: T } | undefined) => {
    if (!entry || seen.has(entry.value)) return;
    seen.add(entry.value);
    ordered.push(entry);
  };
  push(items.find((entry) => entry.locale.toLowerCase() === wanted));
  const base = wanted.split("-")[0];
  if (base) {
    push(items.find((entry) => entry.locale.toLowerCase() === base));
    for (const entry of items) {
      if (entry.locale.toLowerCase().startsWith(`${base}-`)) push(entry);
    }
  }
  return ordered;
}

/**
 * Ranks top-level Skill README files for `locale`: exact locale → neutral base → sorted regional siblings →
 * default `README.md` → `README.en.md`. When `includeOtherLocales` is true (e.g. Studio document switcher),
 * remaining localized READMEs are appended in deterministic order; otherwise they are omitted so local readers
 * fall back to `SKILL.md`.
 */
export function rankLocalSkillReadmes(
  files: readonly string[],
  locale?: string,
  options?: { includeOtherLocales?: boolean },
): string[] {
  const top = [...new Set(files.filter(isSkillReadmeFile))].sort(compareAsciiLower);
  if (!top.length) return [];
  const localized = top.flatMap((file) => {
    const tag = skillReadmeLocale(file);
    return tag ? [{ locale: tag, value: file }] : [];
  });
  const ordered: string[] = [];
  const push = (file: string | undefined) => {
    if (file && !ordered.includes(file)) ordered.push(file);
  };
  for (const entry of rankByLocale(localized, locale)) push(entry.value);
  push(top.find((file) => file.toLowerCase() === "readme.md"));
  push(top.find((file) => file.toLowerCase() === "readme.en.md"));
  if (options?.includeOtherLocales) {
    for (const file of top) push(file);
  }
  return ordered;
}

/**
 * Ranks marketplace README URLs for `locale`: exact locale → neutral base → sorted regional siblings → default
 * `readme` → `en`. When none of those exist (a listing that only ships other languages), falls back to the first
 * sorted locale deterministically because Discover has no local `SKILL.md` archive.
 */
export function rankMarketSkillReadmes(
  entry: { readme?: string; readmes?: Record<string, string> },
  locale?: string,
): { file: string; locale?: string }[] {
  const ordered: { file: string; locale?: string }[] = [];
  const seen = new Set<string>();
  const push = (file: string | undefined, tag?: string) => {
    if (!file || seen.has(file)) return;
    seen.add(file);
    ordered.push(tag ? { file, locale: tag } : { file });
  };
  const entries = entry.readmes
    ? Object.entries(entry.readmes)
        .sort(([left], [right]) => compareAsciiLower(left, right))
        .map(([tag, file]) => ({ locale: tag, value: file }))
    : [];
  for (const match of rankByLocale(entries, locale)) push(match.value, match.locale);
  push(entry.readme);
  if (entries.length) {
    const english = entries.find((each) => each.locale.toLowerCase() === "en");
    if (english) push(english.value, english.locale);
    if (!ordered.length) push(entries[0]!.value, entries[0]!.locale);
  }
  return ordered;
}

/** Top-level Discover shelf groups for OhMyGame plugins. */
export type PluginCategoryGroup = "create" | "engine" | "ship" | "models" | "agents" | "connect";

/** Recommended and publish-enforced maximum number of categories per plugin (primary first). */
export const MAX_PLUGIN_CATEGORIES = 3;

/** Standard Plugins marketplace categories (primary category first; 1–3 per plugin). */
export const PLUGIN_CATEGORIES: readonly { id: string; group: PluginCategoryGroup; name: LocalizedText }[] = [
  { id: "art", group: "create", name: { en: "Art", "zh-CN": "美术" } },
  { id: "3d", group: "create", name: { en: "3D", "zh-CN": "3D" } },
  { id: "audio", group: "create", name: { en: "Audio", "zh-CN": "音频" } },
  { id: "video", group: "create", name: { en: "Video", "zh-CN": "视频" } },
  { id: "design", group: "create", name: { en: "Game design", "zh-CN": "玩法与关卡" } },
  { id: "story", group: "create", name: { en: "Story & text", "zh-CN": "剧情与文本" } },
  { id: "engine", group: "engine", name: { en: "Game engines", "zh-CN": "游戏引擎" } },
  { id: "publishing", group: "ship", name: { en: "Publishing", "zh-CN": "发布" } },
  { id: "online", group: "ship", name: { en: "Online & live ops", "zh-CN": "联机和运营" } },
  { id: "model", group: "models", name: { en: "AI models", "zh-CN": "AI 模型" } },
  { id: "gateway", group: "models", name: { en: "Model gateways", "zh-CN": "模型网关" } },
  { id: "agent", group: "agents", name: { en: "Agents", "zh-CN": "Agent" } },
  { id: "workflow", group: "connect", name: { en: "Workflow", "zh-CN": "工作流" } },
  { id: "testing", group: "connect", name: { en: "Testing", "zh-CN": "测试" } },
  { id: "integration", group: "connect", name: { en: "Services", "zh-CN": "服务集成" } },
];
export const PLUGIN_CATEGORY_IDS: readonly string[] = PLUGIN_CATEGORIES.map((category) => category.id);
const PLUGIN_CATEGORY_BY_ID = new Map(PLUGIN_CATEGORIES.map((category) => [category.id, category]));
export const pluginCategoryGroup = (id: string): PluginCategoryGroup | undefined => PLUGIN_CATEGORY_BY_ID.get(id)?.group;
export const pluginCategoryName = (id: string): LocalizedText | undefined => PLUGIN_CATEGORY_BY_ID.get(id)?.name;

/** Toggles a Discover category chip against a bounded multi-select list while preserving primary-first order. */
export function toggleCategoryChip(selected: readonly string[], id: string, max = MAX_PLUGIN_CATEGORIES): string[] {
  if (selected.includes(id)) return selected.filter((each) => each !== id);
  return selected.length < max ? [...selected, id] : [...selected];
}

/** How big a canvas table can be. */
export const TABLE_LIMITS = { rows: 1000, columns: 100, cell: 10_000 } as const;

/**
 * A CSV or a spreadsheet's TSV: rows of fields, with quoted commas, newlines and doubled quotes. Throws past a table's
 * limits (a header row besides its rows) and on a quote left open. The engine imports tables with it, the page pastes
 * cells.
 */
export function parseDelimited(text: string, delimiter: "," | "\t"): string[][] {
  const { rows: most, columns, cell } = TABLE_LIMITS;
  text = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  const finish = () => {
    row.push(field);
    field = "";
    closed = false;
    if (row.length > columns) throw new Error(`Tables have at most ${columns} columns`);
  };
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[at + 1] === '"') {
        field += '"';
        at++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === delimiter) finish();
    else if (char === "\n" || char === "\r") {
      finish();
      rows.push(row);
      row = [];
      if (char === "\r" && text[at + 1] === "\n") at++;
      if (rows.length > most + 1) throw new Error(`Tables have at most ${most.toLocaleString("en-US")} rows`);
    } else if (char === '"' && !field && !closed) quoted = true;
    else {
      if (closed) throw new Error("Unexpected text after a quoted cell");
      field += char;
    }
    if (field.length > cell) throw new Error(`Cells have at most ${cell.toLocaleString("en-US")} characters`);
  }
  if (quoted) throw new Error("A quoted cell is missing its closing quote");
  if (field || row.length || closed || !rows.length) {
    finish();
    rows.push(row);
  }
  if (rows.length > most + 1) throw new Error(`Tables have at most ${most.toLocaleString("en-US")} rows`);
  return rows;
}

/** One recognized `@<slug>` mention in chat text (`start` points at `@`; `name` is canonical lowercase ASCII). */
export interface MentionSpan {
  start: number;
  end: number;
  name: string;
}

/**
 * Leading boundary characters allowed immediately before `@` (in addition to start of string):
 * whitespace, CJK scripts (Han/Hiragana/Katakana/Hangul), CJK/fullwidth punctuation (excluding fullwidth `＠`),
 * and opening brackets/quotes. Explicitly avoids `\P{ASCII}` so accented Latin/Cyrillic emails (`josé@kit.com`)
 * and Unicode case folding (`/iu` matching ASCII `s`/`k`) never false-match.
 */
const MENTION_LEAD =
  "\\s\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}" +
  "\\u3000-\\u303F\\uFF01-\\uFF0F\\uFF1A-\\uFF1F\\uFF3B-\\uFF40\\uFF5B-\\uFF65([{\"“‘";

const MENTION_FENCE = "```[\\s\\S]*?(?:```|(?![\\s\\S]))";
const MENTION_QUOTE = "^[ \\t]*>.*$";

/**
 * Single-pass mention scanner: skips fenced code blocks (using `(?![\s\S])` instead of `$` so `/m` never stops a
 * multiline fence on line 1), single-line inline code, and `>` quote lines without gluing adjacent text together.
 * Uses explicit ASCII `[A-Za-z0-9]` (no `/i`) and rejects email/domain/path continuations (`@kit.com`, `@kit/foo`,
 * `@kit@bar`, `@ki`x`t`) while allowing prose punctuation (`@kit.`, `(@kit)`, `帮我用@kit-maps做地图`).
 */
const MENTION_SCAN = new RegExp(
  `(${MENTION_FENCE}|\`[^\`\\n]*\`|${MENTION_QUOTE})|` +
    `(^|[${MENTION_LEAD}])(@([A-Za-z0-9][A-Za-z0-9_-]*))(?![A-Za-z0-9_/@\`-]|\\.[A-Za-z0-9])`,
  "gmu",
);

const MENTION_SKIP = new RegExp(`${MENTION_FENCE}|\`[^\`\\n]*(?:\`|$)|${MENTION_QUOTE}`, "gm");
const MENTION_QUERY = new RegExp(`(?:^|[${MENTION_LEAD}])@([\\p{L}\\p{N}\\p{M}_-]*)$`, "u");

/** Extracts every `@<slug>` mention in `text` outside fenced code, inline code, and quote lines. */
export function findMentions(text: string): MentionSpan[] {
  if (!text.includes("@")) return [];
  const spans: MentionSpan[] = [];
  for (const match of text.matchAll(MENTION_SCAN)) {
    const [, skip, lead, token, rawName] = match;
    if (skip || !token || !rawName) continue;
    const start = match.index + (lead?.length ?? 0);
    spans.push({ start, end: start + token.length, name: rawName.toLowerCase() });
  }
  return spans;
}

/**
 * Extracts the active `@query` directly before `caret` for composer autocomplete (supports ASCII slugs, localized
 * Unicode titles like CJK, and CJK-adjacent `@` without spaces), ignoring code blocks, inline code, and quote lines.
 */
export function mentionQueryAt(text: string, caret: number): { from: number; query: string } | undefined {
  const end = Number.isFinite(caret) ? Math.max(0, Math.min(caret, text.length)) : 0;
  const before = text.slice(0, end);
  const match = MENTION_QUERY.exec(before);
  if (!match) return undefined;
  const query = match[1]!;
  const from = before.length - query.length - 1;
  for (const skipped of before.matchAll(MENTION_SKIP)) {
    if (from >= skipped.index && from < skipped.index + skipped[0].length) return undefined;
  }
  return { from, query };
}
