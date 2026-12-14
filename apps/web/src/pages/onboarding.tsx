// First-run 2-step setup (onboarding.tsx), as OhMyGame's: Step 1 picks language, theme and palette with the perched
// Pixel Pup; Step 2 connects AI via OhMyGame account, an installed coding agent, or a model provider API key for Pi.
// Reopening from Settings › About runs in replay mode and returns there without resetting the saved completion flag.
import { type FormEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { navigate } from "../app.tsx";
import { type AppearanceChoice, appearanceChoice, onSystemAppearance, type Palette, paletteChoice, setAppearance, setPalette, systemAppearance } from "../appearance.ts";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { engine, isLocal, onNewEvents } from "../engine.ts";
import { type Language, language, setLanguage, t } from "../i18n.ts";
import { ArrowLeft, Check, Globe2, Key, LogIn, Search, Spinner, X } from "../icons.ts";
import { Avatar, Button, IconButton, Input, SegmentedControl } from "../ui/index.ts";
import { openSignIn, useUser } from "./account.tsx";
import { OnboardingPup } from "./onboarding-pup.tsx";
import { failure, SettingsMark } from "./settings.tsx";
import { SystemThemePreview, ThemePreview } from "./theme-preview.tsx";

type Step = "welcome" | "connect";

interface AgentRow {
  name: string;
  title: string;
  installed: boolean;
  default: boolean;
  hidden: boolean;
  needs?: "signIn" | "key";
}

interface ProviderRow {
  id: string;
  title: string;
  kinds: string[];
  set: boolean;
  enabled: boolean;
  custom?: { url: string };
}

const APPEARANCES: readonly AppearanceChoice[] = ["system", "light", "dark"];
const PALETTES: readonly Palette[] = ["neutral", "warm", "contrast"];
const POPULAR_PROVIDERS = new Set(["openai", "anthropic", "google", "deepseek", "openrouter", "xai", "minimax", "moonshot", "zhipu"]);

export function Onboarding({ replaying = false, onFinish, onClose }: { replaying?: boolean; onFinish: () => void; onClose?: () => void }) {
  const [step, setStep] = useState<Step>("welcome");
  const [lang, setLang] = useState<Language>(language);
  const [appearance, setAppearanceState] = useState<AppearanceChoice>(appearanceChoice);
  const [palette, setPaletteState] = useState<Palette>(paletteChoice);

  const user = useUser();
  const [agents, setAgents] = useState<AgentRow[]>();
  const [providers, setProviders] = useState<ProviderRow[]>();
  const [ownModels, setOwnModels] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [showAllProviders, setShowAllProviders] = useState(false);
  const [editingProvider, setEditingProvider] = useState<string>();
  const [keyDraft, setKeyDraft] = useState("");
  const [saving, setSaving] = useState<string>();
  const [error, setError] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);

  const loadConnect = useCallback(() => {
    void Promise.all([
      engine.run("agents", {}).then((result) => (result.data as { agents: AgentRow[] }).agents, () => [] as AgentRow[]),
      engine.run("providers", {}).then((result) => result.data as { providers: ProviderRow[]; ohmygame?: { signedIn: boolean; models: string[] } }, () => ({ providers: [] as ProviderRow[], ohmygame: undefined })),
    ]).then(([loadedAgents, loadedProviders]) => {
      setAgents(loadedAgents);
      setProviders(loadedProviders.providers);
      setOwnModels(loadedProviders.ohmygame?.models ?? []);
    });
  }, []);

  useEffect(() => {
    if (step !== "connect") return;
    loadConnect();
    addEventListener("focus", loadConnect);
    const stop = onNewEvents((event) => (event.type === "providers.changed" || event.type === "catalog.changed" || event.type === "account.changed") && loadConnect());
    return () => {
      removeEventListener("focus", loadConnect);
      stop();
    };
  }, [step, loadConnect]);

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [step]);

  const installedAgents = (agents ?? []).filter((each) => each.installed && each.name !== "pi" && !each.hidden);
  const languageProviders = (providers ?? []).filter((each) => each.kinds.includes("language") && each.enabled !== false);
  const hasOwnSubscription = Boolean(user && ownModels.length > 0);
  const ready =
    hasOwnSubscription ||
    installedAgents.some((each) => each.needs !== "signIn") ||
    languageProviders.some((each) => each.set);

  const selectAgent = async (name: string) => {
    setSaving(`agent:${name}`);
    setError(undefined);
    try {
      await engine.run("config_set", { key: "chat.agent", value: name });
      loadConnect();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setSaving(undefined);
    }
  };

  const saveKey = async (event: FormEvent, providerId: string) => {
    event.preventDefault();
    if (!isLocal()) return;
    const value = keyDraft.trim();
    if (!value) return;
    setSaving(`provider:${providerId}`);
    setError(undefined);
    try {
      await engine.run("provider_key", { provider: providerId, value });
      setEditingProvider(undefined);
      setKeyDraft("");
      loadConnect();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setSaving(undefined);
    }
  };

  const system = useSyncExternalStore(onSystemAppearance, systemAppearance);
  const shownAppearance: "light" | "dark" = appearance === "system" ? system : appearance;

  const trimmedQuery = query.trim().toLowerCase();
  const matchedProviders = languageProviders.filter((each) => !trimmedQuery || `${each.title} ${each.id}`.toLowerCase().includes(trimmedQuery));
  const primaryProviders = trimmedQuery || showAllProviders ? matchedProviders : matchedProviders.filter((each) => each.set || POPULAR_PROVIDERS.has(each.id));
  const hiddenCount = Math.max(0, matchedProviders.length - primaryProviders.length);

  return (
    <main className={`onboarding onboarding-${step}`} aria-label={t("onboarding.gettingStarted")}>
      {replaying && onClose ? (
        <IconButton size="sm" className="onboarding-close" label={t("common.close")} onClick={onClose}>
          <X size="md" />
        </IconButton>
      ) : null}

      <div className="onboarding-content">
        {step === "welcome" ? (
          <div className="onboarding-stage onboarding-stage-welcome">
            <div className="onboarding-hero">
              <div className="onboarding-brand" aria-hidden="true">
                <BrandLogo size={52} />
              </div>
              <h1 ref={heading} tabIndex={-1}>
                {t("onboarding.welcome")}
              </h1>
            </div>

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

              <div className="onboarding-divider" aria-hidden="true" />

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

              <div className="onboarding-pref-block">
                <span className="onboarding-pref-block-title">{t("settings.palette")}</span>
                <div className="onboarding-theme-grid" role="radiogroup" aria-label={t("settings.palette")}>
                  {PALETTES.map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={palette === value}
                      className={`onboarding-theme-tile${palette === value ? " is-selected" : ""}`}
                      onClick={() => {
                        setPaletteState(value);
                        setPalette(value);
                      }}
                    >
                      <span className="onboarding-theme-preview">
                        <ThemePreview appearance={shownAppearance} palette={value} />
                      </span>
                      <span className="onboarding-theme-label">{t(`settings.palettes.${value}`)}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="onboarding-stage onboarding-stage-connect">
            <div className="onboarding-connect-head">
              <IconButton size="sm" label={t("onboarding.back")} onClick={() => setStep("welcome")}>
                <ArrowLeft size="md" />
              </IconButton>
              <h1 ref={heading} tabIndex={-1}>
                {t("onboarding.chooseProvider")}
              </h1>
              <span className="onboarding-head-spacer" aria-hidden="true" />
            </div>

            {error ? (
              <p className="onboarding-error" role="alert">
                {error}
              </p>
            ) : null}

            <div className="onboarding-connect-stack">
              {/* 1. OhMyGame Account */}
              <section className="onboarding-section" aria-label={t("onboarding.accountSection")}>
                <div className="onboarding-section-head">
                  <span className="onboarding-section-title">{t("onboarding.accountSection")}</span>
                </div>
                <div className="onboarding-card">
                  <div className="onboarding-row">
                    <div className="onboarding-row-main">
                      {user ? (
                        <Avatar name={user.name ?? user.email ?? t("account.you")} src={user.avatarUrl} size={28} />
                      ) : (
                        <span className="onboarding-row-mark" aria-hidden="true">
                          <BrandLogo size={24} />
                        </span>
                      )}
                      <span className="onboarding-row-copy">
                        <strong>{user ? (user.name ?? user.email ?? t("account.you")) : t("onboarding.signInOhMyGame")}</strong>
                        <small>{hasOwnSubscription ? t("onboarding.accountReady") : user ? t("onboarding.accountNoPlan") : t("onboarding.signInOhMyGameHint")}</small>
                      </span>
                    </div>
                    {hasOwnSubscription ? (
                      <span className="onboarding-ready-tag">
                        <Check size="xs" />
                        {t("onboarding.agentReady")}
                      </span>
                    ) : user ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          onFinish();
                          navigate("/settings/account");
                        }}
                      >
                        {t("settings.account.viewPlans")}
                      </Button>
                    ) : (
                      <Button size="sm" variant="primary" icon={<LogIn size="sm" />} onClick={openSignIn}>
                        {t("sidebar.signIn")}
                      </Button>
                    )}
                  </div>
                </div>
              </section>

              {/* 2. Installed Local Coding Agents */}
              {installedAgents.length ? (
                <section className="onboarding-section" aria-label={t("onboarding.detectedAgents")}>
                  <div className="onboarding-section-head">
                    <span className="onboarding-section-title">{t("onboarding.detectedAgents")}</span>
                  </div>
                  <div className="onboarding-card">
                    {installedAgents.map((agent) => (
                      <div key={agent.name} className="onboarding-row">
                        <div className="onboarding-row-main">
                          <SettingsMark id={agent.name} name={agent.title} />
                          <span className="onboarding-row-copy">
                            <strong>{agent.title}</strong>
                            <small>{agent.needs === "signIn" ? t("onboarding.agentSignedOut") : t("onboarding.agentReady")}</small>
                          </span>
                        </div>
                        {agent.needs === "signIn" ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              onFinish();
                              navigate(`/settings/agents/${encodeURIComponent(agent.name)}`);
                            }}
                          >
                            {t("sidebar.signIn")}
                          </Button>
                        ) : agent.default ? (
                          <span className="onboarding-ready-tag">
                            <Check size="xs" />
                            {t("onboarding.selected")}
                          </span>
                        ) : (
                          <Button size="sm" variant="secondary" disabled={saving === `agent:${agent.name}`} onClick={() => void selectAgent(agent.name)}>
                            {saving === `agent:${agent.name}` ? <Spinner size="xs" /> : t("onboarding.useAgent")}
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {/* 3. Model Providers for built-in Pi */}
              <section className="onboarding-section" aria-label={t("onboarding.providers")}>
                <div className="onboarding-section-head">
                  <span className="onboarding-section-title">{t("onboarding.providers")}</span>
                  <span className="onboarding-section-note">{t("onboarding.keyLocal")}</span>
                </div>
                <div className="onboarding-card onboarding-provider-card">
                  <label className="onboarding-search">
                    <Search size="sm" aria-hidden="true" />
                    <input type="search" aria-label={t("onboarding.searchProviders")} placeholder={t("onboarding.searchProviders")} value={query} onChange={(event) => setQuery(event.target.value)} />
                  </label>
                  {!providers ? (
                    <p className="onboarding-card-status" role="status">
                      <Spinner size="sm" />
                      {t("onboarding.loadingProviders")}
                    </p>
                  ) : primaryProviders.length ? (
                    <div className="onboarding-provider-list">
                      {primaryProviders.map((provider) => {
                        const open = editingProvider === provider.id;
                        const busy = saving === `provider:${provider.id}`;
                        return (
                          <div key={provider.id} className="onboarding-provider-item">
                            <div className="onboarding-row">
                              <div className="onboarding-row-main">
                                <SettingsMark id={provider.id} name={provider.title} />
                                <span className="onboarding-row-copy">
                                  <strong>{provider.title}</strong>
                                </span>
                              </div>
                              {provider.set ? (
                                <span className="onboarding-ready-tag">
                                  <Check size="xs" />
                                  {t("onboarding.agentReady")}
                                </span>
                              ) : (
                                <Button
                                  size="sm"
                                  variant={open ? "ghost" : "secondary"}
                                  icon={open ? undefined : <Key size="xs" />}
                                  onClick={() => {
                                    setEditingProvider(open ? undefined : provider.id);
                                    setKeyDraft("");
                                    setError(undefined);
                                  }}
                                >
                                  {open ? t("common.cancel") : t("onboarding.configure")}
                                </Button>
                              )}
                            </div>
                            {open ? (
                              <form className="onboarding-key-form" onSubmit={(event) => void saveKey(event, provider.id)}>
                                <Input
                                  size="sm"
                                  type="password"
                                  autoFocus
                                  placeholder={t("settings.providerApiKey")}
                                  value={keyDraft}
                                  disabled={busy}
                                  onChange={(event) => setKeyDraft(event.target.value)}
                                />
                                <Button size="sm" variant="primary" type="submit" disabled={busy || !keyDraft.trim()} icon={busy ? <Spinner size="xs" /> : undefined}>
                                  {t("common.save")}
                                </Button>
                              </form>
                            ) : null}
                          </div>
                        );
                      })}
                      {hiddenCount > 0 ? (
                        <button type="button" className="onboarding-more-providers" onClick={() => setShowAllProviders(true)}>
                          {t("onboarding.moreProviders", { count: hiddenCount })}
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <p className="onboarding-card-status">{t("onboarding.noProviders")}</p>
                  )}
                </div>
              </section>
            </div>
          </div>
        )}
      </div>

      <footer className="onboarding-footer">
        {step === "welcome" ? (
          <Button variant="primary" className="onboarding-cta" onClick={() => setStep("connect")}>
            {t("onboarding.continue")}
          </Button>
        ) : (
          <Button variant={ready ? "primary" : "secondary"} className="onboarding-cta" onClick={onFinish}>
            {t("onboarding.enterStudio")}
          </Button>
        )}
        <div className="onboarding-progress" role="tablist" aria-label={t("onboarding.gettingStarted")}>
          {(["welcome", "connect"] as const).map((each, index) => (
            <button
              key={each}
              type="button"
              role="tab"
              aria-selected={step === each}
              aria-label={t("onboarding.step", { number: index + 1, title: t(each === "welcome" ? "onboarding.welcomeStep" : "onboarding.providerStep") })}
              className={step === each ? "is-current" : undefined}
              onClick={() => setStep(each)}
            />
          ))}
        </div>
        {!replaying ? (
          <Button variant="ghost" size="sm" onClick={onFinish}>
            {t("onboarding.skipStep")}
          </Button>
        ) : null}
      </footer>
    </main>
  );
}
