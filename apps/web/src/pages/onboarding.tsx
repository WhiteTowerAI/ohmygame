// The local first run and Settings › About replay share one path. Only the final action completes setup.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type AppearanceChoice, appearanceChoice, framelessWindow, type Palette, paletteChoice, setAppearance, setPalette } from "../appearance.ts";
import { BrandLogo } from "../brand/brand-logo.tsx";
import { engine, onNewEvents } from "../engine.ts";
import { type Language, language, setLanguage, t } from "../i18n.ts";
import { ArrowLeft, ArrowRight, Check, ChevronDown, CirclePlus, Globe2, Key, Palette as PaletteIcon, X } from "../icons.ts";
import { captureEvent } from "../telemetry.ts";
import { openPlansDialog } from "../relay-store.ts";
import { Alert, Button, IconButton, Loading, SegmentedControl } from "../ui/index.ts";
import { openSignIn, useUser } from "./account.tsx";
import { CustomProviderDialog, type CustomProviderSummary as Provider } from "./custom-provider.tsx";
import { AgentChoice, agentReady, type Browse, chatProviderReady, type LoadResult, type MediaModels, ProviderChoices } from "./onboarding-options.tsx";
import { OnboardingPup } from "./onboarding-pup.tsx";
import type { AgentRow } from "./settings-agents.tsx";
import { failure, SettingsMark } from "./settings-shared.tsx";
import { SystemThemePreview, ThemePreview } from "./theme-preview.tsx";

const STEPS = ["welcome", "connect", "media"] as const;
type Step = (typeof STEPS)[number];
const APPEARANCES: readonly AppearanceChoice[] = ["system", "light", "dark"];
const PALETTES: readonly Palette[] = ["neutral", "warm", "contrast"];

interface Connections {
  agents: AgentRow[];
  providers: Provider[];
  hiddenModels: ReadonlySet<string>;
  accountReady: boolean;
  models?: MediaModels;
  error?: string;
  modelError?: string;
}

const EMPTY_HIDDEN: ReadonlySet<string> = new Set();

export function Onboarding({ replaying = false, onFinish, onClose }: { replaying?: boolean; onFinish: () => void; onClose?: () => void }) {
  const [step, setStep] = useState<Step>("welcome");
  const [lang, setLang] = useState<Language>(language);
  const [appearance, setAppearanceState] = useState<AppearanceChoice>(appearanceChoice);
  const [palette, setPaletteState] = useState<Palette>(paletteChoice);
  const user = useUser();
  const [connections, setConnections] = useState<Connections>();
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState<boolean>();
  const [chatList, setChatList] = useState<Browse>({ filter: "language" });
  const [mediaList, setMediaList] = useState<Browse>({ filter: "all" });
  const [addingCustom, setAddingCustom] = useState(false);
  const [saving, setSaving] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const scroll = useRef({ welcome: 0, connect: 0, media: 0 });
  const sequence = useRef(0);
  const inFlight = useRef<{ seq: number; promise: Promise<LoadResult> } | undefined>(undefined);
  const refreshFrame = useRef(0);
  const writingKey = useRef(false);

  // A sign-in can finish in another window. An older probe must not replace its result.
  const load = useCallback(async (force = false): Promise<LoadResult> => {
    cancelAnimationFrame(refreshFrame.current);
    if (writingKey.current && !force) return inFlight.current?.promise ?? { ok: false };
    const current = ++sequence.current;
    const promise = (async (): Promise<LoadResult> => {
      const [local, offered, listed] = await Promise.allSettled([engine.run("agents", {}), engine.run("providers", {}), engine.run("models", {})]);
      if (current !== sequence.current) return inFlight.current && inFlight.current.seq > current ? inFlight.current.promise : { ok: false };
      const agents = local.status === "fulfilled" ? (local.value.data as { agents: AgentRow[] }).agents : undefined;
      const catalog = offered.status === "fulfilled"
        ? offered.value.data as { providers: Provider[]; hiddenModels?: string[]; ohmygame?: { signedIn: boolean; enabled: boolean; models: string[] } }
        : undefined;
      const account = catalog?.ohmygame;
      const accountReady = Boolean(account?.signedIn && account.enabled !== false && account.models.length > 0);
      const error = local.status === "rejected" ? failure(local.reason) : offered.status === "rejected" ? failure(offered.reason) : undefined;
      const modelError = listed.status === "rejected" ? failure(listed.reason) : undefined;
      setConnections((last) => ({
        agents: agents ?? last?.agents ?? [],
        providers: catalog?.providers ?? last?.providers ?? [],
        hiddenModels: catalog ? new Set(catalog.hiddenModels ?? []) : (last?.hiddenModels ?? EMPTY_HIDDEN),
        accountReady: catalog ? accountReady : Boolean(last?.accountReady),
        models: listed.status === "fulfilled" ? listed.value.data as MediaModels : last?.models,
        error,
        modelError,
      }));
      if (local.status === "fulfilled" && offered.status === "fulfilled") {
        setKeysOpen((open) => open ?? !(accountReady || agents?.some(agentReady)));
      }
      return error ? { ok: false, error } : { ok: true };
    })();
    inFlight.current = { seq: current, promise };
    return promise;
  }, []);

  // Saving a first key can install a plugin and emit several changes. Refresh once after
  // the write settles, even on failure, since the install may already have succeeded.
  const saveKey = async (provider: string, value: string) => {
    setSaving(true);
    writingKey.current = true;
    try {
      await engine.run("provider_key", { provider, value });
    } finally {
      writingKey.current = false;
      await load(true);
      setSaving(false);
    }
  };

  useEffect(() => {
    const refresh = () => void load();
    refresh();
    addEventListener("focus", refresh);
    const stop = onNewEvents((event) => {
      if (!["providers.changed", "catalog.changed", "account.changed", "plugin.changed", "relay.catalog.changed"].includes(event.type)) return;
      cancelAnimationFrame(refreshFrame.current);
      refreshFrame.current = requestAnimationFrame(refresh);
    });
    return () => {
      sequence.current++;
      inFlight.current = undefined;
      cancelAnimationFrame(refreshFrame.current);
      removeEventListener("focus", refresh);
      stop();
    };
  }, [load]);

  const go = (next: Step) => {
    scroll.current[step] = content.current?.scrollTop ?? 0;
    setStep(next);
  };
  const firstPaint = useRef(true);
  useLayoutEffect(() => {
    if (firstPaint.current) firstPaint.current = false;
    else heading.current?.focus({ preventScroll: true });
    if (content.current) content.current.scrollTop = scroll.current[step];
  }, [step]);

  const { agents = [], providers = [], hiddenModels = EMPTY_HIDDEN, accountReady, models } = connections ?? {};
  const installed = agents.filter((agent) => !agent.hidden && agent.name !== "pi" && agent.installed);
  const missing = agents.filter((agent) => !agent.hidden && !agent.installed && agent.install);
  const enabled = providers.filter((provider) => provider.enabled);
  const hasKey = enabled.some((provider) => chatProviderReady(provider, hiddenModels));
  const method = accountReady ? "account" : agents.some(agentReady) ? "agent_cli" : hasKey ? "api_key" : "skipped";
  const ready = method !== "skipped";
  const media = step === "media";
  const error = connections?.error ?? (media ? connections?.modelError : undefined);
  const next = () => {
    if (!media) return go(step === "welcome" ? "connect" : "media");
    if (!replaying) captureEvent("onboarding_completed", { connect_method: method });
    onFinish();
  };

  return (
    <main className="onboarding" aria-label={t("onboarding.gettingStarted")}>
      {framelessWindow() ? <div className="window-drag-region" aria-hidden="true" data-tauri-drag-region /> : null}
      {replaying && onClose ? (
        <IconButton size="sm" className="onboarding-close" label={t("common.close")} onClick={onClose} disabled={saving}>
          <X size="md" />
        </IconButton>
      ) : null}

      <div className="onboarding-content" key={step} ref={content}>
        {step === "welcome" ? (
          <div className="onboarding-stage">
            <header className="onboarding-hero">
              <BrandLogo seasonal size={48} />
              <h1 ref={heading} tabIndex={-1}>
                {t("onboarding.welcome")}
              </h1>
            </header>

            <div className="onboarding-card onboarding-welcome-card">
              <OnboardingPup seasonal />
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
              <IconButton size="sm" className="onboarding-back" label={t("onboarding.back")} onClick={() => go(media ? "connect" : "welcome")} disabled={saving}>
                <ArrowLeft size="md" />
              </IconButton>
              <h1 ref={heading} tabIndex={-1}>
                {media ? t("onboarding.mediaTitle") : t("onboarding.connectTitle")}
              </h1>
              <p>{media ? t("onboarding.mediaHint") : t("onboarding.connectHint")}</p>
            </header>
            {error ? <Alert tone="danger" title={error} action={<Button size="sm" onClick={() => void load()}>{t("common.retry")}</Button>} /> : null}
            {!connections ? <Loading /> : (
              <>
                {!media ? (
                  <section className="onboarding-section" aria-labelledby="onboarding-ohmygame">
                    <h2 id="onboarding-ohmygame" className="onboarding-section-title">
                      {t("onboarding.ohmygameAccount")}
                    </h2>
                    <div className="onboarding-card">
                      <div className="onboarding-row">
                        <span className="onboarding-row-mark" aria-hidden="true">
                          <BrandLogo size={20} />
                        </span>
                        <span className="onboarding-row-copy">
                          <strong>OhMyGame</strong>
                          <small>
                            {accountReady
                              ? t("onboarding.ohmygameReadyHint")
                              : user
                                ? models?.media.some((list) => !list.off && list.models.some((m) => m.name.startsWith("ohmygame/")))
                                  ? t("onboarding.ohmygameMediaOnlyHint")
                                  : t("onboarding.ohmygameNoPlanHint")
                                : t("onboarding.ohmygameSignedOutHint")}
                          </small>
                        </span>
                        {accountReady ? (
                          <span className="onboarding-ready-tag">
                            <Check size="xs" aria-hidden="true" />
                            {t("onboarding.ready")}
                          </span>
                        ) : user ? (
                          <Button size="sm" variant="primary" onClick={() => openPlansDialog()}>
                            {t("settings.account.viewPlans")}
                          </Button>
                        ) : (
                          <div className="onboarding-row-actions">
                            <Button size="sm" variant="ghost" onClick={() => openPlansDialog()}>
                              {t("settings.account.viewPlans")}
                            </Button>
                            <Button size="sm" variant="primary" onClick={openSignIn}>
                              {t("sidebar.signIn")}
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  </section>
                ) : null}

                {!media && (installed.length || missing.length) ? (
                  <section className="onboarding-section" aria-label={t("onboarding.detectedAgents")}>
                    {installed.length ? <h2 className="onboarding-section-title">{t("onboarding.detectedAgents")}</h2> : null}
                    <div className="onboarding-card">
                      {installed.map((agent) => <AgentChoice key={agent.name} agent={agent} load={load} />)}
                      {missing.length ? (
                        <button type="button" className="onboarding-row onboarding-unfold onboarding-agents" aria-expanded={agentsOpen} onClick={() => setAgentsOpen(!agentsOpen)}>
                          <span className="onboarding-marks" aria-hidden="true">
                            {missing.slice(0, 4).map((agent) => (
                              <SettingsMark key={agent.name} id={agent.name} name={agent.title} icon={agent.icon} plugin={agent.plugin} />
                            ))}
                          </span>
                          <span className="onboarding-row-copy">
                            <strong>{installed.length ? t("onboarding.otherAgents") : t("onboarding.detectedAgents")}</strong>
                          </span>
                          {!installed.length ? <span className="onboarding-install-label">{t("projects.agentMissingAction")}</span> : null}
                          <ChevronDown size="sm" aria-hidden="true" />
                        </button>
                      ) : null}
                      {agentsOpen ? missing.map((agent) => <AgentChoice key={agent.name} agent={agent} load={load} />) : null}
                    </div>
                  </section>
                ) : null}

                <section className="onboarding-section" aria-label={media ? t("onboarding.mediaTitle") : t("onboarding.providers")}>
                  {!media ? (
                    <div className="onboarding-section-head">
                      <h2 className="onboarding-section-title">{t("onboarding.providers")}</h2>
                      <Button size="sm" variant="ghost" icon={<CirclePlus size="sm" />} onClick={() => setAddingCustom(true)} disabled={saving}>
                        {t("settings.providerCustom")}
                      </Button>
                    </div>
                  ) : null}
                  {!media && !keysOpen ? (
                    <div className="onboarding-card">
                      <button type="button" className="onboarding-row onboarding-unfold" aria-expanded="false" onClick={() => setKeysOpen(true)}>
                        <span className="onboarding-row-mark" aria-hidden="true"><Key size="md" /></span>
                        <span className="onboarding-row-copy">
                          <strong>{t("onboarding.useOwnKey")}</strong>
                          <small>{t("onboarding.keyLocal")}</small>
                        </span>
                        <ChevronDown size="sm" aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <ProviderChoices
                      browse={media ? mediaList : chatList}
                      onBrowse={media ? setMediaList : setChatList}
                      agents={agents}
                      providers={enabled}
                      hiddenModels={hiddenModels}
                      models={models}
                      load={load}
                      saving={saving}
                      saveKey={saveKey}
                    />
                  )}
                </section>
              </>
            )}
          </div>
        )}
      </div>
      {addingCustom ? (
        <CustomProviderDialog
          existingNames={providers.filter((provider) => provider.custom).map((provider) => provider.title)}
          onClose={() => setAddingCustom(false)}
          onSaved={() => {
            setAddingCustom(false);
            setKeysOpen(true);
            void load();
          }}
        />
      ) : null}

      <footer className="onboarding-footer">
        <Button key={step} variant={step === "connect" && !ready ? "secondary" : "primary"} className="onboarding-cta" onClick={next} disabled={saving}>
          {media
            ? replaying ? t("common.done") : ready ? t("onboarding.start") : t("onboarding.enter")
            : step === "connect" && !ready ? t("onboarding.skip") : t("onboarding.continue")}
          {!media ? <ArrowRight size="sm" aria-hidden="true" /> : null}
        </Button>
        <span className="onboarding-progress" role="progressbar" aria-label={t("onboarding.gettingStarted")} aria-valuemin={1} aria-valuemax={STEPS.length} aria-valuenow={STEPS.indexOf(step) + 1}>
          {STEPS.map((each) => <span key={each} className={step === each ? "is-current" : undefined} />)}
        </span>
      </footer>
    </main>
  );
}
