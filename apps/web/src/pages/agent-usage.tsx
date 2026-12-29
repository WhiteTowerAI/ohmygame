// An agent's subscription windows (`omg chat limits`), as OhMyGame's agent-usage.tsx shows them: a short label, a bar
// that turns amber near the limit and red at it, and the share used; a window whose reset passed counts as empty.
import { usdQuotas, type AccountQuotas, type AgentLimit } from "@omg/protocol";
import { language, t } from "../i18n.ts";
import { includedUsagePercent, money } from "../relay-store.ts";

/** "5-hour", "Weekly": what a window covers, from its length; a bucket other than the agent's own is named. */
function windowLabel(limit: AgentLimit, agent: string): string {
  const minutes = limit.windowMinutes ?? 0;
  const window =
    minutes <= 0
      ? t("agentUsage.window")
      : minutes === 7 * 24 * 60
        ? t("agentUsage.weekly")
        : minutes === 24 * 60
          ? t("agentUsage.daily")
          : minutes % (24 * 60) === 0
            ? t("agentUsage.days", { count: minutes / (24 * 60) })
            : minutes % 60 === 0
              ? t("agentUsage.hours", { count: minutes / 60 })
              : t("agentUsage.minutes", { count: minutes });
  const bucket = limit.id.split("/")[0] ?? "";
  return bucket && bucket !== agent ? `${bucket} · ${window}` : window;
}

const wasReset = (limit: AgentLimit, now: number) => limit.resetsAt !== undefined && limit.resetsAt * 1000 <= now;

/** "Resets in 2h 27m", to the minute. */
function resetLabel(limit: AgentLimit, now: number): string | undefined {
  if (limit.resetsAt === undefined) return undefined;
  if (wasReset(limit, now)) return t("agentUsage.wasReset");
  const minutes = Math.max(1, Math.ceil((limit.resetsAt * 1000 - now) / 60_000));
  const [days, hours, rest] = [Math.floor(minutes / (24 * 60)), Math.floor((minutes % (24 * 60)) / 60), minutes % 60];
  return t("agentUsage.resetsIn", { time: days ? `${days}d ${hours}h` : hours ? `${hours}h ${rest}m` : `${rest}m` });
}

/** Each window in a row; `compact` keeps a narrow menu to numbers, with the whole window on hover. */
export function AgentUsageInline({ limits, agent, compact = false, now = Date.now() }: { limits: readonly AgentLimit[]; agent: string; compact?: boolean; now?: number }) {
  return (
    <span className="agent-usage-inline">
      {limits.map((reported) => {
        const percent = wasReset(reported, now) ? 0 : Math.round(reported.usedPercent);
        const window = windowLabel(reported, agent);
        const used = t("agentUsage.used", { percent });
        return (
          <span key={reported.id} data-tooltip={[window, used, resetLabel(reported, now)].filter(Boolean).join(" · ")}>
            <small>{window}</small>
            <span className={`cloud-quota-meter agent-usage-meter${percent >= 95 ? " is-danger" : percent >= 80 ? " is-warning" : ""}`} role="meter" aria-label={window} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={used}>
              <span style={{ width: `${percent}%` }} />
            </span>
            <small>{compact ? `${percent}%` : used}</small>
          </span>
        );
      })}
    </span>
  );
}

/** Compact OhMyGame subscription quota row shown inside the Chat ModelPicker when an `ohmygame/*` model is selected. */
export function OhMyGameQuotaInline({ quotas, planName }: { quotas?: AccountQuotas; planName?: string }) {
  const { included, extraUsd } = usdQuotas(quotas);
  if (!included) return null;
  const { totalUsd, remainingUsd, resetsAt } = included;
  const percent = Math.round(includedUsagePercent(included));
  const resetText = resetsAt
    ? new Intl.DateTimeFormat(language(), { month: "short", day: "numeric" }).format(new Date(resetsAt))
    : undefined;
  const label = planName ? `OhMyGame · ${planName}` : "OhMyGame";
  const tooltip = [
    t("settings.account.includedUsage", { amount: money(remainingUsd), total: money(totalUsd) }),
    ...(resetText ? [t("settings.account.quotaResets", { time: resetText })] : []),
    ...(extraUsd > 0 ? [t("settings.account.extraBalance", { amount: money(extraUsd) })] : []),
  ].join(" · ");
  return (
    <span className="agent-usage-inline">
      <span data-tooltip={tooltip}>
        <small>{label}</small>
        <span
          className={`cloud-quota-meter agent-usage-meter${percent >= 95 ? " is-danger" : percent >= 80 ? " is-warning" : ""}`}
          role="meter"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={tooltip}
        >
          <span style={{ width: `${percent}%` }} />
        </span>
        <small>{money(remainingUsd + extraUsd)}</small>
      </span>
    </span>
  );
}

/** Each window on a row of its own with when it resets: an agent's page in Settings. */
export function AgentUsageRows({ limits, agent, now = Date.now() }: { limits: readonly AgentLimit[]; agent: string; now?: number }) {
  return limits.map((reported) => {
    const percent = wasReset(reported, now) ? 0 : Math.round(reported.usedPercent);
    const window = windowLabel(reported, agent);
    return (
      <div key={reported.id} className="settings-row is-compact agent-usage-row">
        <div className="settings-row-text">
          <strong>{window}</strong>
          <span>{resetLabel(reported, now) ?? ""}</span>
        </div>
        <div className="settings-row-control">
          <span className={`cloud-quota-meter agent-usage-meter${percent >= 95 ? " is-danger" : percent >= 80 ? " is-warning" : ""}`} role="meter" aria-label={window} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <span style={{ width: `${percent}%` }} />
          </span>
          <small>{t("agentUsage.used", { percent })}</small>
        </div>
      </div>
    );
  });
}
