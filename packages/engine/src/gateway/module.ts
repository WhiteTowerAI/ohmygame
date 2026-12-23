// Public gateway & subscription catalog entries and barrel exports.
// Wires CloudClient + AccountState + RelayCatalog + Gateway cleanly into the engine's command catalog.
import type { AccountBilling, AccountQuotas } from "@omg/protocol";
import { Type } from "typebox";
import { type CloudClient } from "../account/cloud-client.ts";
import { type AccountState } from "../account/state.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { mayOpenBrowser } from "../core/web.ts";
import { type RelayCatalog } from "../relay-catalog/catalog.ts";
import { GATEWAY_PATH } from "../relay-catalog/project.ts";

export { GATEWAY_KEY_VARIABLE, isOwnModel, relayModelId as relayModel } from "../relay-catalog/project.ts";
export { hasOhMyGameChatModels, ownModels, readRelaySnapshot, RelayCatalog, relayCatalogFor } from "../relay-catalog/catalog.ts";
export { RelayCredentials } from "./credentials.ts";
export { parseRetryAfterMs, recentRelayErrors, relayError } from "./errors.ts";
export { Gateway, gatewayAccess } from "./proxy.ts";

const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

function formatIsoDate(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined;
}

function includedBucket(quotas: AccountQuotas | undefined) {
  return quotas?.buckets.find((bucket) => bucket.kind === "included" && bucket.unit === "usd_quota");
}

function describeBilling(billing: AccountBilling, quotas: AccountQuotas | undefined, dashboardUrl: string): string {
  const { current, payment_issue: paymentIssue, paused, state } = billing;
  if (current) {
    const parts = [current.plan_name];
    const bucket = includedBucket(quotas);
    if (bucket) {
      const perUsd = bucket.units_per_usd || 500_000;
      const totalUsd = bucket.total_usd ?? bucket.total / perUsd;
      const remainingUsd = bucket.remaining_usd ?? Math.max(bucket.available / perUsd, 0);
      parts.push(`${money(remainingUsd)} of ${money(totalUsd)} left`);
    }
    const renewDate = formatIsoDate(current.period.renews_at);
    const endDate = formatIsoDate(current.period.ends_at);
    if (current.managed_by === "admin" || current.cancel_at_period_end || !renewDate) {
      if (endDate) parts.push(`ends ${endDate}`);
    } else {
      parts.push(`renews ${renewDate}`);
    }
    if (current.pending_change) {
      const eff = formatIsoDate(current.pending_change.effective_at);
      parts.push(`switching to ${current.pending_change.plan_name}${eff ? ` on ${eff}` : ""}`);
    }
    if (paymentIssue) parts.push(`payment ${paymentIssue.status}`);
    if (current.managed_by === "admin") return `${parts.join(" · ")}.`;
    return `${parts.join(" · ")}. Manage at ${dashboardUrl}/billing.`;
  }
  if (state === "activating" || billing.fulfillment?.state === "pending") {
    return "Activating your subscription. Refresh in a moment.";
  }
  if (paymentIssue) return `${paymentIssue.plan_name} needs payment (${paymentIssue.status}). Manage at ${dashboardUrl}/billing.`;
  if (paused) return `${paused.plan_name} is paused. Manage at ${dashboardUrl}/billing.`;
  if (billing.account_status === "suspended") return `Account suspended. Manage at ${dashboardUrl}/billing.`;
  return `Not subscribed. View plans at ${dashboardUrl}/plans.`;
}

interface GatewayEntriesOptions {
  cloud: CloudClient;
  accountState: AccountState;
  relayCatalog: RelayCatalog;
  openBrowser: (url: string) => boolean;
}

export function gatewayEntries(options: GatewayEntriesOptions): Entry[] {
  const { cloud, accountState, relayCatalog, openBrowser } = options;

  const subscriptionPayload = (billing: AccountBilling, quotas: AccountQuotas | undefined) => {
    const dashboardUrl = cloud.accountUrl();
    return {
      text: describeBilling(billing, quotas, dashboardUrl),
      data: {
        billing,
        ...(quotas ? { quotas } : {}),
        dashboardUrl,
        plansUrl: `${dashboardUrl}/plans`,
        billingUrl: `${dashboardUrl}/billing`,
      },
    };
  };

  return [
    defineEntry({
      name: "account_subscription",
      command: ["account", "subscription"],
      summary: "Show your OhMyGame subscription plan and included quotas",
      description:
        "Shows your active OhMyGame subscription billing state, renewal or expiry date, and included quota buckets. Pass --refresh to force fresh billing, quotas, and model catalog reads.",
      risk: "read",
      scope: "global",
      input: Type.Object({
        refresh: Type.Optional(Type.Boolean({ description: "Refresh billing, quotas, and available OhMyGame models" })),
      }),
      async run(input, context) {
        const fresh = Boolean(input.refresh);
        const billing = await accountState.getBilling({ fresh, signal: context.signal, notifyCatalogStale: !fresh });
        const quotas = await accountState.getQuotas({ fresh, signal: context.signal }).catch(() => accountState.cachedQuotas());
        if (fresh) {
          await relayCatalog.refresh({ force: true, signal: context.signal }).catch(() => {});
        } else {
          // If billing says active but local catalog has no entitled paid models (or vice versa), sync now.
          const hasEntitledPaid = relayCatalog.entitledModels().some((model) => model.billing_type === "plan_quota");
          const shouldHavePaid = billing.account_status === "active" && Boolean(billing.current);
          if (shouldHavePaid !== hasEntitledPaid) {
            await relayCatalog.refresh({ signal: context.signal }).catch(() => {});
          }
        }
        return subscriptionPayload(billing, quotas);
      },
    }),

    defineEntry({
      name: "account_reconcile",
      command: ["account", "reconcile"],
      agents: false,
      summary: "Reconcile your OhMyGame Stripe subscription status",
      description:
        "Asks OhMyGame's cloud to reconcile Stripe payment status, refreshes quotas and the model catalog when entitlements or catalog revision changed, and returns the updated subscription state.",
      risk: "write",
      scope: "global",
      input: Type.Object({
        sessionId: Type.Optional(Type.String({ minLength: 1, description: "Optional Stripe Checkout session ID to reconcile" })),
      }),
      async run(input, context) {
        const billing = await accountState.reconcile(input.sessionId, { signal: context.signal, notifyCatalogStale: false });
        const quotas = await accountState.getQuotas({ fresh: true, signal: context.signal }).catch(() => accountState.cachedQuotas());
        const snap = relayCatalog.snapshot();
        const catalogRevisionChanged = Boolean(billing.catalog_revision && billing.catalog_revision !== snap.revision);
        const planChanged = (billing.current?.plan_key ?? null) !== (snap.currentPlanKey ?? null);
        const hasEntitledPaid = relayCatalog.entitledModels().some((model) => model.billing_type === "plan_quota");
        const shouldHavePaid = billing.account_status === "active" && Boolean(billing.current);
        if (catalogRevisionChanged || planChanged || shouldHavePaid !== hasEntitledPaid) {
          await relayCatalog.refresh({ force: true, signal: context.signal }).catch(() => {});
        }
        return subscriptionPayload(billing, quotas);
      },
    }),

    defineEntry({
      name: "account_plans",
      command: ["account", "plans"],
      agents: false,
      summary: "List available OhMyGame subscription plans and free tier",
      description:
        "Shows OhMyGame's free tier (including daily 3D credits) and paid subscription plans, included usage quotas, and included models with multipliers. Works even when signed out.",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run(_input, context) {
        const result = await cloud.plans({ signal: context.signal });
        if (result.notModified) {
          throw new Error("Unexpected 304 without ETag");
        }
        const { plans, free_tier: freeTier, catalog_revision: catalogRevision, catalog_warnings: catalogWarnings } = result.data;
        const dashboardUrl = cloud.accountUrl();
        const lines = plans.length
          ? [
              ...plans.map((plan) => {
                const quota = plan.quota_usd ? ` · ${money(plan.quota_usd)}/${plan.interval} included` : "";
                const count = plan.models.length ? ` · ${plan.models.length} models` : "";
                const status = plan.available ? "" : " (unavailable)";
                return `  ${plan.key}  ${plan.name}  ${money(plan.price)}/${plan.interval}${quota}${count}${status}`;
              }),
              `Subscribe with \`omg account checkout <plan>\` or at ${dashboardUrl}/plans.`,
            ]
          : ["No paid plans are currently available."];
        return {
          text: lines.join("\n"),
          data: {
            plans,
            freeTier,
            catalogRevision,
            catalogWarnings,
            dashboardUrl,
            plansUrl: `${dashboardUrl}/plans`,
          },
        };
      },
    }),

    defineEntry({
      name: "account_checkout",
      command: ["account", "checkout"],
      agents: false,
      summary: "Start Stripe Checkout for an OhMyGame subscription plan",
      description: "Creates a Stripe Checkout link for the chosen plan (see `omg account plans`) and opens it in your browser.",
      risk: "write",
      scope: "global",
      positional: ["plan"],
      input: Type.Object({
        plan: Type.String({ minLength: 1, description: "Plan key from `omg account plans`" }),
        browser: Type.Boolean({ default: true, description: "Open the browser; --no-browser only prints the address" }),
      }),
      async run(input, context) {
        const url = await accountState.checkout(input.plan.trim(), context.signal);
        const opened = mayOpenBrowser(context, input.browser) && openBrowser(url);
        return {
          text: opened ? "Opened Stripe Checkout in your browser." : url,
          data: opened ? { opened: true } : { url, opened: false },
        };
      },
    }),

    defineEntry({
      name: "account_billing",
      command: ["account", "billing"],
      agents: false,
      summary: "Open Stripe billing management for your OhMyGame subscription",
      description: "Creates a Stripe Customer Portal link to manage your payment method, invoices, or cancellation, and opens it in your browser.",
      risk: "write",
      scope: "global",
      input: Type.Object({
        browser: Type.Boolean({ default: true, description: "Open the browser; --no-browser only prints the address" }),
      }),
      async run(input, context) {
        const url = await cloud.portal(context.signal);
        const opened = mayOpenBrowser(context, input.browser) && openBrowser(url);
        return {
          text: opened ? "Opened billing management in your browser." : url,
          data: opened ? { opened: true } : { url, opened: false },
        };
      },
    }),

    defineEntry({
      name: "account_plan_change_preview",
      command: ["account", "plan-change-preview"],
      agents: false,
      summary: "Preview upgrading or downgrading your OhMyGame subscription plan",
      risk: "read",
      scope: "global",
      positional: ["plan"],
      input: Type.Object({
        plan: Type.String({ minLength: 1, description: "Target plan key from `omg account plans`" }),
      }),
      async run(input, context) {
        const preview = await cloud.changePreview(input.plan.trim(), context.signal);
        const charge = preview.immediate_charge_minor > 0 ? ` (${money(preview.immediate_charge_minor / 100)} charged now)` : "";
        const text =
          preview.kind === "upgrade"
            ? `Upgrade from ${preview.current_plan_key} to ${preview.target_plan_name}${charge}; new quota ${money(preview.new_quota_usd)}.`
            : `Downgrade from ${preview.current_plan_key} to ${preview.target_plan_name} on ${formatIsoDate(preview.effective_at) ?? preview.effective_at}.`;
        const apply = `omg account plan-change ${preview.target_plan_key} --quote-token ${preview.quote_token}`;
        return { text: `${text}\nWithin 10 minutes, apply it with: ${apply}`, data: preview };
      },
    }),

    defineEntry({
      name: "account_plan_change",
      command: ["account", "plan-change"],
      agents: false,
      summary: "Apply an upgrade or schedule a downgrade for your OhMyGame subscription",
      risk: "write",
      scope: "global",
      positional: ["plan"],
      input: Type.Object({
        plan: Type.String({ minLength: 1, description: "Target plan key from `omg account plans`" }),
        quoteToken: Type.String({ minLength: 1, description: "Quote token returned by `omg account plan-change-preview`" }),
      }),
      async run(input, context) {
        const billing = await accountState.applyChange(input.plan.trim(), {
          quoteToken: input.quoteToken,
          signal: context.signal,
          notifyCatalogStale: false,
        });
        await relayCatalog.refresh({ force: true, signal: context.signal }).catch(() => {});
        const quotas = await accountState.getQuotas({ fresh: true, signal: context.signal }).catch(() => accountState.cachedQuotas());
        const dashboardUrl = cloud.accountUrl();
        return {
          text: describeBilling(billing, quotas, dashboardUrl),
          data: { billing, ...(quotas ? { quotas } : {}), dashboardUrl },
        };
      },
    }),

    defineEntry({
      name: "account_plan_change_cancel",
      command: ["account", "plan-change-cancel"],
      agents: false,
      summary: "Cancel a scheduled OhMyGame subscription plan change",
      risk: "write",
      scope: "global",
      input: Type.Object({}),
      async run(_input, context) {
        const billing = await accountState.cancelChange(context.signal);
        const quotas = accountState.cachedQuotas();
        const dashboardUrl = cloud.accountUrl();
        return {
          text: describeBilling(billing, quotas, dashboardUrl),
          data: { billing, ...(quotas ? { quotas } : {}), dashboardUrl },
        };
      },
    }),

    defineEntry({
      name: "account_usage",
      command: ["account", "usage"],
      summary: "Show your OhMyGame subscription quotas and last 30 days of usage",
      description: "Your OhMyGame subscription billing status, quota buckets, and recent relay + Cloud 3D usage.",
      risk: "read",
      scope: "global",
      input: Type.Object({
        page: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000, description: "Which page of requests" })),
        days: Type.Optional(Type.Integer({ minimum: 1, maximum: 90, description: "How many days to include (1-90)" })),
        source: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("relay"), Type.Literal("cloud_3d")])),
        refresh: Type.Optional(Type.Boolean({ description: "Refresh billing, quotas, and available OhMyGame models" })),
      }),
      async run(input, context) {
        const page = input.page ?? 1;
        const fresh = Boolean(input.refresh);
        const [usage, billing, quotas] = await Promise.all([
          cloud.usage({ page, days: input.days, source: input.source, signal: context.signal }),
          page === 1 ? accountState.getBilling({ fresh, signal: context.signal, notifyCatalogStale: !fresh }).catch(() => undefined) : Promise.resolve(undefined),
          page === 1 ? accountState.getQuotas({ fresh, signal: context.signal }).catch(() => undefined) : Promise.resolve(undefined),
        ]);
        if (fresh) await relayCatalog.refresh({ force: true, signal: context.signal }).catch(() => {});
        const dashboardUrl = cloud.accountUrl();
        const tokens = (count: number) => count.toLocaleString("en-US");
        const totalSpend = usage.summary.total_spend_usd;
        const limit = usage.pagination.limit ?? 20;
        const totalPages = usage.pagination.total_pages ?? Math.max(1, Math.ceil(usage.pagination.total / limit));
        const lines = [
          ...(billing ? [describeBilling(billing, quotas, dashboardUrl)] : []),
          `Last ${usage.summary.range_days} days: ${money(totalSpend)} over ${usage.summary.total_requests} ${usage.summary.total_requests === 1 ? "request" : "requests"}.`,
          ...usage.records.map((rec) => {
            const when = rec.occurred_at.slice(0, 16).replace("T", " ");
            return `  ${when}  ${rec.model_id}  ${tokens(rec.input_tokens)} in, ${tokens(rec.output_tokens)} out  ${money(rec.amount_usd)}`;
          }),
          ...(totalPages > 1 ? [`Page ${usage.pagination.page} of ${totalPages}: --page for another.`] : []),
        ];
        return {
          text: lines.join("\n"),
          data: {
            summary: usage.summary,
            records: usage.records,
            ...(usage.cloud_3d_jobs ? { cloud_3d_jobs: usage.cloud_3d_jobs } : {}),
            pagination: { ...usage.pagination, total_pages: totalPages },
            currency: usage.currency,
            ...(billing ? { billing } : {}),
            ...(quotas ? { quotas } : {}),
            dashboardUrl,
            plansUrl: `${dashboardUrl}/plans`,
            billingUrl: `${dashboardUrl}/billing`,
          },
        };
      },
    }),

    defineEntry({
      name: "gateway_status",
      command: ["gateway"],
      agents: false,
      summary: "Show OhMyGame's local gateway address, sync state, and entitled models by agent and modality",
      description: `Agents on this computer reach OhMyGame's models at <engine>${GATEWAY_PATH}/v1 (and ${GATEWAY_PATH}/v1beta for Gemini) using the engine's token; the engine adds the account's relay credential. Needs you signed in to OhMyGame.`,
      risk: "read",
      scope: "global",
      input: Type.Object({
        refresh: Type.Optional(Type.Boolean({ description: "Force re-sync from OhMyGame Cloud (ignoring cache/ETag)" })),
        ensureFresh: Type.Optional(Type.Boolean({ description: "Ensure the local catalog is fresh within SWR before returning" })),
      }),
      async run(input, context) {
        if (!cloud.cloudUrl()) {
          throw new EngineError("unavailable", "OhMyGame's cloud isn't set up on this engine.", {
            next: "omg config set cloud.url <url>",
            retryable: false,
          });
        }
        if (!cloud.signedIn()) {
          throw new EngineError("auth_required", "Using OhMyGame's models needs you signed in to OhMyGame.", {
            next: "omg account login",
          });
        }
        if (input.refresh) {
          const result = await relayCatalog.refresh({ force: true, ignoreEtag: true, signal: context.signal });
          if (result.status === "failed" && !relayCatalog.models().length) {
            throw new EngineError("unavailable", result.error ?? "Couldn't refresh OhMyGame's models.", { retryable: true });
          }
        } else if (input.ensureFresh || !relayCatalog.models().length) {
          await relayCatalog.ensureFresh({ signal: context.signal });
        }
        const snap = relayCatalog.snapshot();
        const entitled = snap.models.filter((m) => m.entitled);
        return {
          text: [
            `OhMyGame's models at ${snap.url}:`,
            ...(entitled.length ? entitled.map((model) => `  ${model.id}`) : ["  (none for this account)"]),
          ].join("\n"),
          data: snap,
        };
      },
    }),
  ];
}
