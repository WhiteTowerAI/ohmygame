// First-run setup in two steps. Welcome: language, theme and palette, with the perched Pixel Pup. Connect: any one
// way to reach a model is enough — a coding agent already on this computer, or an API key for Pi, plus an optional
// folded section for media-generation providers. The OhMyGame account isn't offered until its plans are on sale,
// though one already signed in with a plan counts as ready.
// The keys stay folded when another way is already ready, and the most used providers for the page's language come first.
// What the step needs loads on the first paint, so it doesn't shift in while the person reads it.
// Reopening from Settings › About runs in replay mode and returns there without resetting the saved completion flag.
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { type AppearanceChoice, appearanceChoice, framelessWindow, type Palette, paletteChoice, setAppearance, setPalette } from "../appearance.ts";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { engine, isLocal, onNewEvents } from "../engine.ts";
import { type Language, language, setLanguage, t, type Words, wordsIn } from "../i18n.ts";
import { ArrowLeft, ArrowRight, Check, ChevronDown, CirclePlus, ExternalLink, Globe2, Image, Key, Palette as PaletteIcon, Spinner, X } from "../icons.ts";
import { captureEvent } from "../telemetry.ts";
import { Button, IconButton, Input, SearchInput, SegmentedControl } from "../ui/index.ts";
import { CustomProviderDialog } from "./custom-provider.tsx";
import { OnboardingPup } from "./onboarding-pup.tsx";
import { failure, SettingsMark } from "./settings-shared.tsx";
import { SystemThemePreview, ThemePreview } from "./theme-preview.tsx";

type Step = "welcome" | "connect";
const STEPS: readonly Step[] = ["welcome", "connect"];

interface AgentRow {
  name: string;
  title: string;
  plugin?: string;
  icon?: string;
  installed: boolean;
  hidden: boolean;
  needs?: "signIn" | "key";
}

interface ProviderRow {
  id: string;
  title: string;
  displayName?: Words;
  plugin?: string;
  pluginKey?: string;
  icon?: string;
  kinds: string[];
  set: boolean;
  enabled: boolean;
  keyUrl?: string;
  oauthOnly?: boolean;
  multiStepApiKey?: boolean;
  requiresBaseUrl?: boolean;
  custom?: { url: string; api: string; preset?: string; models: string[] };
}

interface ModelsOverview {
  media?: { media: string; models: unknown[] }[];
  codexImage?: boolean;
  antigravityImage?: boolean;
}

const APPEARANCES: readonly AppearanceChoice[] = ["system", "light", "dark"];
const PALETTES: readonly Palette[] = ["neutral", "warm", "contrast"];
const MEDIA_KINDS = ["image", "video", "audio", "3d"] as const;
// The providers people in each language reach for first; the rest wait behind "more".
const POPULAR: Record<Language, readonly string[]> = {
  en: ["openai", "anthropic", "google", "openrouter", "deepseek"],
  "zh-CN": ["deepseek", "moonshotai-cn", "kimi-coding", "zhipu", "minimax-cn", "openrouter"],
};
const POPULAR_MEDIA: Record<Language, readonly string[]> = {
  en: ["fal", "openai", "google", "openrouter", "elevenlabs", "meshy"],
  "zh-CN": ["volcengine", "openrouter", "google", "openai", "fal", "tripo"],
};

const providerTitle = (provider: ProviderRow) => (provider.displayName ? wordsIn(provider.displayName) : provider.title);
const mediaKindsOf = (provider: ProviderRow) => MEDIA_KINDS.filter((kind) => provider.kinds.includes(kind));

export function Onboarding({ replaying = false, onFinish, onClose }: { replaying?: boolean; onFinish: () => void; onClose?: () => void }) {
  const [step, setStep] = useState<Step>("welcome");
  const [lang, setLang] = useState<Language>(language);
  const [appearance, setAppearanceState] = useState<AppearanceChoice>(appearanceChoice);
  const [palette, setPaletteState] = useState<Palette>(paletteChoice);

  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [providers, setProviders] = useState<ProviderRow[]>();
  const [modelsOverview, setModelsOverview] = useState<ModelsOverview>();
  const [accountReady, setAccountReady] = useState(false);
  // Whether the API keys are unfolded: decided once, when the first load says if another way is ready.
  const [keysOpen, setKeysOpen] = useState<boolean>();
  const [allProviders, setAllProviders] = useState(false);
  const [mediaOpen, setMediaOpen] = useState(false);
  const [allMediaProviders, setAllMediaProviders] = useState(false);
  const [query, setQuery] = useState("");
  const [editingKey, setEditingKey] = useState<string>();
  const [addingCustom, setAddingCustom] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const local = isLocal();
  const heading = useRef<HTMLHeadingElement>(null);

  const loadConnect = useCallback(() => {
    void Promise.all([
      engine.run("agents", {}).then((result) => (result.data as { agents: AgentRow[] }).agents.filter(listed), () => [] as AgentRow[]),
      engine.run("providers", {}).then((result) => result.data as { providers: ProviderRow[]; ohmygame?: { signedIn: boolean; models: string[] } }, () => ({ providers: [] as ProviderRow[], ohmygame: undefined })),
      engine.run("models", {}).then((result) => result.data as ModelsOverview, () => ({}) as ModelsOverview),
    ]).then(([loadedAgents, loadedProviders, loadedModels]) => {
      const account = Boolean(loadedProviders.ohmygame?.signedIn && loadedProviders.ohmygame.models.length);
      setAgents(loadedAgents);
      setProviders(loadedProviders.providers);
      setModelsOverview(loadedModels);
      setAccountReady(account);
      setKeysOpen((open) => open ?? !(account || loadedAgents.some(agentReady)));
    });
  }, []);

  useEffect(() => {
    loadConnect();
    addEventListener("focus", loadConnect);
    const stop = onNewEvents((event) => (event.type === "providers.changed" || event.type === "catalog.changed" || event.type === "account.changed" || event.type === "plugin.changed") && loadConnect());
    return () => {
      removeEventListener("focus", loadConnect);
      stop();
    };
  }, [loadConnect]);

  const firstPaint = useRef(true);
  useEffect(() => {
    // Not on the first paint: the page opens without a focus ring; moving between steps tells a screen reader where it is.
    if (firstPaint.current) firstPaint.current = false;
    else heading.current?.focus({ preventScroll: true });
  }, [step]);

  const languageProviders = (providers ?? []).filter((each) => each.kinds.includes("language") && each.enabled !== false);
  const isProviderReady = (each: ProviderRow) => each.set || Boolean(each.custom);
  const ready = accountReady || agents.some(agentReady) || languageProviders.some(isProviderReady);
  const completeOnboarding = (method?: "agent_cli" | "api_key" | "account" | "skipped") => {
    if (!replaying) {
      const connectMethod =
        method ?? (accountReady ? "account" : agents.some(agentReady) ? "agent_cli" : languageProviders.some(isProviderReady) ? "api_key" : "skipped");
      captureEvent("onboarding_completed", { connect_method: connectMethod });
    }
    onFinish();
  };

  const orderByPopular = (list: ProviderRow[], preferred: readonly string[]) => {
    const rank = (provider: ProviderRow) => (isProviderReady(provider) ? -1 : preferred.includes(provider.id) ? preferred.indexOf(provider.id) : preferred.length);
    return [...list].sort((a, b) => rank(a) - rank(b));
  };

  const popular = POPULAR[lang];
  const ordered = orderByPopular(languageProviders, popular);
  const trimmedQuery = query.trim().toLowerCase();
  const listedProviders = allProviders
    ? ordered.filter((each) => !trimmedQuery || `${providerTitle(each)} ${each.id}`.toLowerCase().includes(trimmedQuery))
    : ordered.filter((each) => isProviderReady(each) || popular.includes(each.id));
  const moreCount = ordered.length - listedProviders.length;

  const mediaProviders = (providers ?? []).filter((each) => each.enabled !== false && mediaKindsOf(each).length > 0);
  const popularMedia = POPULAR_MEDIA[lang];
  const orderedMedia = orderByPopular(mediaProviders, popularMedia);
  const listedMediaProviders = allMediaProviders ? orderedMedia : orderedMedia.filter((each) => isProviderReady(each) || popularMedia.includes(each.id));
  const moreMediaCount = orderedMedia.length - listedMediaProviders.length;
  const readyMediaKinds = MEDIA_KINDS.filter((kind) => (modelsOverview?.media?.find((entry) => entry.media === kind)?.models.length ?? 0) > 0);
  const cliImageRows = [
    ...(modelsOverview?.codexImage ? [{ id: "codex", markName: "Codex", title: "Codex Image" }] : []),
    ...(modelsOverview?.antigravityImage ? [{ id: "antigravity", markName: "Antigravity", title: "Antigravity Image" }] : []),
  ];
  const existingCustomNames = (providers ?? []).filter((each) => Boolean(each.custom)).map((each) => each.title);

  const editKey = (scopeKey?: string) => {
    setEditingKey(scopeKey);
    setKeyDraft("");
    setError(undefined);
  };

  const saveKey = async (event: FormEvent, providerId: string) => {
    event.preventDefault();
    const value = keyDraft.trim();
    if (!value) return;
    setSaving(true);
    setError(undefined);
    try {
      await engine.run("provider_key", { provider: providerId, value });
      editKey(undefined);
      loadConnect();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setSaving(false);
    }
  };

  const renderProviderRow = (provider: ProviderRow, scope: "lang" | "media", subtitle?: string) => {
    const scopeKey = `${scope}:${provider.id}`;
    const open = editingKey === scopeKey;
    const title = providerTitle(provider);
    const needsSettingsPage = Boolean(provider.oauthOnly || provider.multiStepApiKey || provider.requiresBaseUrl || (provider.plugin && !provider.pluginKey && !provider.custom));
    return (
      <div key={scopeKey} className="onboarding-provider">
        <div className="onboarding-row">
          <SettingsMark id={provider.custom?.preset ?? provider.id} name={title} icon={provider.icon} plugin={provider.plugin} />
          <span className="onboarding-row-copy">
            <strong>{title}</strong>
            {subtitle ? <small>{subtitle}</small> : null}
          </span>
          {isProviderReady(provider) ? (
            <ReadyTag />
          ) : needsSettingsPage ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                // Guided OAuth / multi-step / multi-key setup lives on the provider's settings page.
                onFinish();
                navigate(`/settings/providers/${encodeURIComponent(provider.id)}`);
              }}
            >
              {provider.oauthOnly ? t("sidebar.signIn") : t("onboarding.configure")}
            </Button>
          ) : (
            <Button size="sm" variant={open ? "ghost" : "secondary"} aria-expanded={open} onClick={() => editKey(open ? undefined : scopeKey)}>
              {open ? t("common.cancel") : t("onboarding.configure")}
            </Button>
          )}
        </div>
        {open ? (
          <form className="onboarding-key-form" onSubmit={(event) => void saveKey(event, provider.id)} onKeyDown={(event) => event.key === "Escape" && editKey(undefined)}>
            <div className="onboarding-key-field">
              <Input
                size="sm"
                type="password"
                autoFocus
                autoComplete="off"
                aria-label={t("settings.providerApiKey")}
                placeholder={t("settings.providerApiKey")}
                value={keyDraft}
                disabled={saving}
                aria-invalid={Boolean(error)}
                onChange={(event) => {
                  setKeyDraft(event.target.value);
                  setError(undefined);
                }}
              />
              <Button size="sm" variant="primary" type="submit" disabled={saving || !keyDraft.trim()} icon={saving ? <Spinner size="xs" /> : undefined}>
                {t("common.save")}
              </Button>
            </div>
            {error ? (
              <p className="onboarding-key-error" role="alert">
                {error}
              </p>
            ) : provider.keyUrl ? (
              <a className="onboarding-key-link" href={provider.keyUrl} target="_blank" rel="noreferrer">
                {t("onboarding.getKey", { name: title })}
                <ExternalLink size="xs" aria-hidden="true" />
              </a>
            ) : null}
          </form>
        ) : null}
      </div>
    );
  };

  return (
    <main className="onboarding" aria-label={t("onboarding.gettingStarted")}>
      {framelessWindow() ? <div className="window-drag-region" aria-hidden="true" data-tauri-drag-region /> : null}
      {replaying && onClose ? (
        <IconButton size="sm" className="onboarding-close" label={t("common.close")} onClick={onClose}>
          <X size="md" />
        </IconButton>
      ) : null}

      <div className="onboarding-content">
        {step === "welcome" ? (
          <div className="onboarding-stage">
            <header className="onboarding-hero">
              <BrandLogo size={48} />
              <h1 ref={heading} tabIndex={-1}>
                {t("onboarding.welcome")}
              </h1>
            </header>

            <div className="onboarding-card onboarding-welcome-card">
              <OnboardingPup />
              <div className="onboarding-pref-row">
                <span className="onboarding-pref-label">
                  <Globe2 size="md" aria-hidden="true" />
                  <span>{t("account.language")}</span>
                </span>
                <SegmentedControl<Language>
                  size="sm"
                  label={t("account.language")}
                  value={lang}
                  onChange={(next) => {
                    setLang(next);
                    setLanguage(next);
                  }}
                  options={[
                    { value: "zh-CN", label: "简体中文" },
                    { value: "en", label: "English" },
                  ]}
                />
              </div>

              <div className="onboarding-pref-block">
                <span className="onboarding-pref-block-title">{t("settings.theme")}</span>
                <div className="onboarding-theme-grid" role="radiogroup" aria-label={t("settings.theme")}>
                  {APPEARANCES.map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={appearance === value}
                      className={`onboarding-theme-tile${appearance === value ? " is-selected" : ""}`}
                      onClick={() => {
                        setAppearanceState(value);
                        setAppearance(value);
                      }}
                    >
                      <span className="onboarding-theme-preview">
                        {value === "system" ? <SystemThemePreview palette={palette} /> : <ThemePreview appearance={value} palette={palette} />}
                      </span>
                      <span className="onboarding-theme-label">{t(`settings.appearances.${value}`)}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="onboarding-pref-row">
                <span className="onboarding-pref-label">
                  <PaletteIcon size="md" aria-hidden="true" />
                  <span>{t("settings.palette")}</span>
                </span>
                <SegmentedControl<Palette>
                  size="sm"
                  label={t("settings.palette")}
                  value={palette}
                  onChange={(next) => {
                    setPaletteState(next);
                    setPalette(next);
                  }}
                  options={PALETTES.map((value) => ({ value, label: t(`settings.palettes.${value}`) }))}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="onboarding-stage">
            <header className="onboarding-connect-head">
              <IconButton size="sm" className="onboarding-back" label={t("onboarding.back")} onClick={() => setStep("welcome")}>
                <ArrowLeft size="md" />
              </IconButton>
              <h1 ref={heading} tabIndex={-1}>
                {t("onboarding.connectTitle")}
              </h1>
              <p>{t("onboarding.connectHint")}</p>
            </header>

            {!providers || keysOpen === undefined ? (
              <section className="onboarding-section" aria-label={t("onboarding.providers")}>
                <div className="onboarding-card">
                  <p className="onboarding-card-status" role="status">
                    <Spinner size="sm" />
                    {t("onboarding.loadingProviders")}
                  </p>
                </div>
              </section>
            ) : (
              <>
                {agents.length ? (
                  <section className="onboarding-section" aria-labelledby="onboarding-agents">
                    <h2 id="onboarding-agents" className="onboarding-section-title">
                      {t("onboarding.detectedAgents")}
                    </h2>
                    <div className="onboarding-card">
                      {agents.map((agent) => (
                        <div key={agent.name} className="onboarding-row">
                          <SettingsMark id={agent.name} name={agent.title} icon={agent.icon} plugin={agent.plugin} />
                          <span className="onboarding-row-copy">
                            <strong>{agent.title}</strong>
                            {agent.needs ? <small>{agent.needs === "signIn" ? t("onboarding.agentSignedOut") : t("onboarding.agentNeedsModel")}</small> : null}
                          </span>
                          {agent.needs === "signIn" ? (
                            <Button size="sm" onClick={() => {
                                // Its sign-in is on the agent's settings page: the setup ends there.
                                completeOnboarding("agent_cli");
                                navigate(`/settings/agents/${encodeURIComponent(agent.name)}`);
                              }}>
                              {t("sidebar.signIn")}
                            </Button>
                          ) : agent.needs ? null : (
                            <ReadyTag />
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                ) : null}

                <section className="onboarding-section" aria-labelledby="onboarding-keys">
                  <div className="onboarding-section-head">
                    <h2 id="onboarding-keys" className="onboarding-section-title">
                      {t("onboarding.providers")}
                    </h2>
                    {local ? (
                      <Button size="sm" variant="ghost" icon={<CirclePlus size="sm" />} onClick={() => setAddingCustom(true)}>
                        {t("settings.providerCustom")}
                      </Button>
                    ) : null}
                  </div>
                  <div className="onboarding-card">
                    {!keysOpen ? (
                  <button type="button" className="onboarding-row onboarding-unfold" aria-expanded="false" onClick={() => setKeysOpen(true)}>
                    <span className="onboarding-row-mark" aria-hidden="true">
                      <Key size="md" />
                    </span>
                    <span className="onboarding-row-copy">
                      <strong>{t("onboarding.useOwnKey")}</strong>
                      <small>{t("onboarding.keyLocal")}</small>
                    </span>
                    <ChevronDown size="sm" aria-hidden="true" />
                  </button>
                ) : (
                  <>
                    {allProviders ? (
                      <div className="onboarding-search">
                        <SearchInput size="sm" label={t("onboarding.searchProviders")} placeholder={t("onboarding.searchProviders")} value={query} onChange={setQuery} />
                      </div>
                    ) : null}
                    {listedProviders.map((provider) => renderProviderRow(provider, "lang"))}
                    {allProviders && !listedProviders.length ? <p className="onboarding-card-status">{t("onboarding.noProviders")}</p> : null}
                    {!allProviders && moreCount > 0 ? (
                      <button
                        type="button"
                        className="onboarding-more"
                        onClick={() => {
                          setAllProviders(true);
                          // The button goes; the search that takes its place keeps the focus on the list.
                          requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".onboarding-search input")?.focus());
                        }}
                      >
                        {t("onboarding.moreProviders", { count: moreCount })}
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            </section>

                {orderedMedia.length || cliImageRows.length ? (
                  <section className="onboarding-section" aria-labelledby="onboarding-media">
                    <div className="onboarding-section-head">
                      <h2 id="onboarding-media" className="onboarding-section-title">
                        {t("onboarding.mediaProviders")}
                      </h2>
                    </div>
                    <div className="onboarding-card">
                      {!mediaOpen ? (
                        <button type="button" className="onboarding-row onboarding-unfold" aria-expanded="false" onClick={() => setMediaOpen(true)}>
                          <span className="onboarding-row-mark" aria-hidden="true">
                            <Image size="md" />
                          </span>
                          <span className="onboarding-row-copy">
                            <strong>{t("onboarding.mediaSetup")}</strong>
                            <small>
                              {readyMediaKinds.length
                                ? t("onboarding.mediaReadySummary", { kinds: readyMediaKinds.map((kind) => t(`settings.providerKinds.${kind}`)).join(lang === "zh-CN" ? "、" : ", ") })
                                : t("onboarding.mediaHint")}
                            </small>
                          </span>
                          <ChevronDown size="sm" aria-hidden="true" />
                        </button>
                      ) : (
                        <>
                          {cliImageRows.map((cli) => (
                            <div key={cli.id} className="onboarding-row">
                              <SettingsMark id={cli.id} name={cli.markName} />
                              <span className="onboarding-row-copy">
                                <strong>{cli.title}</strong>
                                <small>{t("settings.providerKinds.image")}</small>
                              </span>
                              <ReadyTag />
                            </div>
                          ))}
                          {listedMediaProviders.map((provider) =>
                            renderProviderRow(
                              provider,
                              "media",
                              mediaKindsOf(provider)
                                .map((kind) => t(`settings.providerKinds.${kind}`))
                                .join(" · "),
                            ),
                          )}
                          {!allMediaProviders && moreMediaCount > 0 ? (
                            <button type="button" className="onboarding-more" onClick={() => setAllMediaProviders(true)}>
                              {t("onboarding.moreMediaProviders", { count: moreMediaCount })}
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </section>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>
      {addingCustom ? (
        <CustomProviderDialog
          existingNames={existingCustomNames}
          onClose={() => setAddingCustom(false)}
          onSaved={() => {
            setAddingCustom(false);
            setKeysOpen(true);
            loadConnect();
          }}
        />
      ) : null}

      <footer className="onboarding-footer">
        {step === "welcome" ? (
          <Button variant="primary" className="onboarding-cta" onClick={() => setStep("connect")}>
            {t("onboarding.continue")}
            <ArrowRight size="sm" aria-hidden="true" />
          </Button>
        ) : (
          <Button variant={ready ? "primary" : "secondary"} className="onboarding-cta" onClick={() => completeOnboarding()}>
            {replaying ? t("common.done") : ready ? t("onboarding.start") : t("onboarding.later")}
          </Button>
        )}
        <span className="onboarding-progress" aria-hidden="true">
          {STEPS.map((each) => (
            <span key={each} className={step === each ? "is-current" : undefined} />
          ))}
        </span>
      </footer>
    </main>
  );
}

/** The agents the step lists: installed and shown, without Pi, which the API keys are for. */
const listed = (agent: AgentRow) => agent.installed && agent.name !== "pi" && !agent.hidden;
/** An agent whose own models answer without anything more: signed in, and not waiting for a key. */
const agentReady = (agent: AgentRow) => !agent.needs;

function ReadyTag() {
  return (
    <span className="onboarding-ready-tag">
      <Check size="xs" aria-hidden="true" />
      {t("onboarding.ready")}
    </span>
  );
}
