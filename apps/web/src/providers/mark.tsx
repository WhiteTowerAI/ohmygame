import { BrandLogo } from "../brand/brand-logo.tsx";
import { modelIconProvider, PROVIDER_ICONS } from "./icons.ts";

/** A provider's or model's logo, or its first letter for one without. */
export function ProviderMark({ provider, model, name, size = 14 }: { provider?: string; model?: string; name?: string; size?: number }) {
  const key = provider ? modelIconProvider(provider, model) : undefined;
  if (key === "ohmygame") {
    return (
      <span className="provider-mark is-color" style={{ width: size, height: size }} aria-hidden="true">
        <BrandLogo size={size} />
      </span>
    );
  }
  const icon = key ? PROVIDER_ICONS[key] : undefined;
  if (icon) return <img className={`provider-mark is-${icon.tone}`} src={icon.src} width={size} height={size} alt="" aria-hidden="true" />;
  const initial = (name ?? provider ?? "").trim().charAt(0).toUpperCase();
  return initial ? (
    <span className="provider-mark is-initial" style={{ width: size, height: size, fontSize: Math.round(size * 0.62) }} aria-hidden="true">
      {initial}
    </span>
  ) : null;
}
