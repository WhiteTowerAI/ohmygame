import { useEffect, useRef, useState } from "react";
import type {
  AgentModelCatalog,
  AgentModelRef,
  CustomProviderDetails,
  ModelAuthMethod,
  ProviderSummary,
} from "../shared/contracts.js";
import type { OnboardingStatus, OnboardingStep } from "../shared/onboarding.js";
import {
  findAgentModel,
  preferredAgentModel,
  recommendedAgentModel,
} from "../shared/agent-models.js";
import {
  isAgentRuntimeId,
  nativeEffort,
  type AgentRuntimeId,
} from "../shared/agent-runtimes.js";
import { clampReasoningLevel } from "../shared/reasoning.js";
import {
  getCustomProvider,
  listModels,
  listProviders,
  MODELS_CHANGED_EVENT,
  setProviderEnabled,
  updateAgentDefaults,
} from "./api.js";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Globe2,
  Key,
  LogIn,
  Palette as PaletteIcon,
  Plug,
  Plus,
  Search,
  Server,
  Settings,
  Spinner,
  X,
} from "./icons.js";
import { ActiveProviderAuth } from "./models-settings.js";
import { CustomProviderForm } from "./custom-provider-dialog.js";
import { CanvasChipSelect } from "./canvas-chip-select.js";
import { PROVIDER_ICONS } from "./provider-icons.js";
import { groupProviders } from "./provider-groups.js";
import {
  isLocalModelProvider,
  LOCAL_MODEL_PROVIDERS,
  withLocalModelProviders,
  type LocalModelProviderId,
} from "./local-model-providers.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { WindowDragRegion } from "./window-drag-region.js";
import { OnboardingAgents } from "./onboarding-agents.js";
import { OnboardingPup } from "./onboarding-pup.js";
import { FluidList } from "./onboarding-list.js";
import { BrandLogo } from "./brand-logo.js";
import {
  readAppearance,
  readPalette,
  setAppearance as persistAppearance,
  setPalette,
  type Appearance,
  type Palette,
} from "./appearance.js";
import {
  applyLanguagePreference,
  language,
  t,
  type UiLanguage,
} from "./i18n.js";
import { Button, IconButton, SegmentedControl } from "./ui/index.js";
import "./onboarding.css";

type Connection = { provider: ProviderSummary; method: ModelAuthMethod };

type AddingState =
  | { kind: "custom" }
  | { kind: "preset"; preset: LocalModelProviderId }
  | { kind: "edit"; settings: CustomProviderDetails };

const STEPS: readonly OnboardingStep[] = ["welcome", "connect"];
const THEMES: readonly Appearance[] = ["system", "light", "dark"];

export function Onboarding({
  step,
  replaying = false,
  onClose,
  onStepChange,
  onFinish,
}: {
  step: OnboardingStep;
  replaying?: boolean;
  onClose?: () => void;
  onStepChange: (step: OnboardingStep) => Promise<void>;
  onFinish: (status: Exclude<OnboardingStatus, "pending">) => Promise<void>;
}) {
  const generation = useReadyRuntimeGeneration();
  const [uiLang, setUiLang] = useState<UiLanguage>(() => language);
  const [appearance, setAppearanceState] = useState<Appearance>(readAppearance);
  const [palette, setPaletteState] = useState<Palette>(readPalette);

  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [catalog, setCatalog] = useState<AgentModelCatalog>({
    models: [],
    defaultReasoningLevel: "medium",
  });
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;

  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [providerError, setProviderError] = useState<string>();
  const [loadingProviders, setLoadingProviders] = useState(true);
  const [running, setRunning] = useState(false);
  const [savingProvider, setSavingProvider] = useState(false);
  const [savingAgent, setSavingAgent] = useState(false);
  const busy = running || savingProvider || savingAgent;
  const failedAction = useRef<(() => Promise<void>) | undefined>(undefined);
  const [connection, setConnection] = useState<Connection>();
  const [adding, setAdding] = useState<AddingState>();
  const [refresh, setRefresh] = useState(0);
  const [selectedAgent, setSelectedAgent] = useState<"pi" | AgentRuntimeId>();
  const [selectedModels, setSelectedModels] = useState<
    Partial<Record<"pi" | AgentRuntimeId, AgentModelRef>>
  >({});
  const [connectedProvider, setConnectedProvider] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);

  const preferredModel = preferredAgentModel(
    catalog.models,
    undefined,
    catalog.defaultModel,
  );
  const model = phase === "ready" ? preferredModel : undefined;
  const activeAgent =
    selectedAgent ??
    (isAgentRuntimeId(preferredModel?.provider)
      ? preferredModel.provider
      : "pi");
  const agentModels = catalog.models.filter((item) =>
    activeAgent === "pi"
      ? !isAgentRuntimeId(item.provider)
      : item.provider === activeAgent,
  );
  const agentModel =
    phase === "ready"
      ? preferredAgentModel(
          agentModels,
          selectedModels[activeAgent],
          activeAgent === "pi" && connectedProvider
            ? catalog.defaultModel?.provider === connectedProvider
              ? catalog.defaultModel
              : recommendedAgentModel(agentModels, connectedProvider)
            : catalog.defaultModel,
        )
      : undefined;

  const languageProviders = providers.filter(
    (provider) =>
      provider.capabilities.includes("language") &&
      // A plugin's provider is set up on the plugin's page, after setup.
      (!provider.plugin || chatConnected(provider)) &&
      // Signing in to OpenAI covers ChatGPT subscriptions; keep the legacy entry only once saved.
      (provider.id !== "openai-codex" || chatConnected(provider)),
  );

  useEffect(() => {
    if (step !== "connect") return;
    let active = true,
      sequence = 0;
    setLoadingProviders(true);
    const load = () => {
      const current = ++sequence;
      void listProviders()
        .then((loaded) => {
          if (!active || current !== sequence) return;
          setProviders(loaded);
          setProviderError(undefined);
          setLoadingProviders(false);
        })
        .catch((cause) => {
          if (!active || current !== sequence) return;
          setProviderError(errorMessage(cause));
          setLoadingProviders(false);
        });
    };
    load();
    window.addEventListener(MODELS_CHANGED_EVENT, load);
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener(MODELS_CHANGED_EVENT, load);
      window.removeEventListener("focus", load);
    };
  }, [step, generation, refresh]);

  useEffect(() => {
    if (!adding) heading.current?.focus({ preventScroll: true });
  }, [step, adding, connection]);

  useEffect(() => {
    if (step === "welcome") return;
    setPhase("loading");
    let active = true,
      sequence = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const load = () => {
      clearTimeout(retry);
      const current = ++sequence;
      void listModels({ agentRuntimes: true })
        .then((loadedCatalog) => {
          if (!active || current !== sequence) return;
          setCatalog(loadedCatalog);
          setPhase("ready");
          setLoadError(undefined);
          if (
            (loadedCatalog.loadingRuntimes?.length ||
              loadedCatalog.loadingProviders?.length) &&
            attempts++ < 6
          )
            retry = setTimeout(load, 3_000);
        })
        .catch((cause) => {
          if (!active || current !== sequence) return;
          setPhase("error");
          setLoadError(errorMessage(cause));
        });
    };
    const reload = () => {
      attempts = 0;
      load();
    };
    reload();
    window.addEventListener(MODELS_CHANGED_EVENT, reload);
    window.addEventListener("focus", reload);
    return () => {
      active = false;
      clearTimeout(retry);
      window.removeEventListener(MODELS_CHANGED_EVENT, reload);
      window.removeEventListener("focus", reload);
    };
  }, [step, generation, refresh]);

  async function run(action: () => Promise<void>) {
    if (running) return;
    setRunning(true);
    setError(undefined);
    try {
      await action();
      failedAction.current = undefined;
    } catch (cause) {
      failedAction.current = action;
      setError(errorMessage(cause));
    } finally {
      setRunning(false);
    }
  }

  async function connect(provider: ProviderSummary, method: ModelAuthMethod) {
    selectAgent("pi");
    const latest = await listProviders();
    setProviders(latest);
    const current = latest.find((item) => item.id === provider.id);
    if (!current) throw new Error(t("onboarding.providerUnavailable"));
    if (chatConnected(current)) {
      if (current.enabled === false) {
        await setProviderEnabled(current.id, true);
      }
      completed(current.id);
    } else if (current.custom) {
      const settings = await getCustomProvider(current.id);
      setAdding({ kind: "edit", settings });
    } else {
      setConnection({ provider: current, method });
    }
  }

  async function chooseModel(
    current: AgentModelCatalog,
    next: AgentModelCatalog["models"][number],
  ) {
    if (findAgentModel([next], current.defaultModel)) return;
    await updateAgentDefaults(
      isAgentRuntimeId(next.provider)
        ? {
            model: next,
            nativeReasoningLevel: nativeEffort(
              next,
              current.defaultNativeReasoningLevel,
            ),
          }
        : {
            model: next,
            reasoningLevel: clampReasoningLevel(
              current.defaultReasoningLevel,
              next.reasoningLevels,
            ),
          },
    );
    setCatalog((value) => ({ ...value, defaultModel: next }));
  }

  function completed(providerId: string) {
    setConnection(undefined);
    setSelectedAgent("pi");
    setConnectedProvider(providerId);
    setSelectedModels((value) => ({ ...value, pi: undefined }));
  }

  function selectAgent(id: "pi" | AgentRuntimeId) {
    if (agentModel)
      setSelectedModels((value) => ({ ...value, [activeAgent]: agentModel }));
    setSelectedAgent(id);
    setError(undefined);
    failedAction.current = undefined;
  }

  function navigate(next: OnboardingStep) {
    if (busy) return;
    const reset = () => {
      setAdding(undefined);
      setConnection(undefined);
      setError(undefined);
      failedAction.current = undefined;
    };
    if (next === step) {
      if (adding || connection) reset();
      return;
    }
    void run(async () => {
      await onStepChange(next);
      reset();
      setLoadError(undefined);
    });
  }

  function finishSetup() {
    if (busy || !agentModel) return;
    const chosen = agentModel;
    void run(async () => {
      await chooseModel(catalogRef.current, chosen);
      await onFinish("completed");
    });
  }

  const inSubview = Boolean(adding || connection);
  const systemAppearance =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  const resolvedAppearance =
    appearance === "system" ? systemAppearance : appearance;

  const welcomeContent = (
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
        <div className="onboarding-pref-row">
          <span className="onboarding-pref-label">
            <span className="onboarding-pref-icon" aria-hidden="true">
              <Globe2 size="md" />
            </span>
            <span>{t("settings.appearance.language")}</span>
          </span>
          <SegmentedControl
            size="sm"
            label={t("settings.appearance.languageLabel")}
            value={uiLang}
            onChange={(next) => setUiLang(applyLanguagePreference(next))}
            options={[
              { value: "zh-CN", label: "简体中文" },
              { value: "en", label: "English" },
            ]}
          />
        </div>

        <div className="onboarding-divider" aria-hidden="true" />

        <div className="onboarding-pref-block">
          <span className="onboarding-pref-block-title">
            {t("settings.appearance.theme")}
          </span>
          <div
            className="onboarding-theme-grid"
            role="radiogroup"
            aria-label={t("settings.appearance.theme")}
          >
            {THEMES.map((value) => {
              const selected = appearance === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`onboarding-theme-tile${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    setAppearanceState(value);
                    persistAppearance(value);
                  }}
                >
                  {value === "system" ? (
                    <span
                      className="onboarding-wireframe-split"
                      aria-hidden="true"
                    >
                      <StudioWireframe appearance="light" palette={palette} />
                      <StudioWireframe appearance="dark" palette={palette} />
                    </span>
                  ) : (
                    <StudioWireframe appearance={value} palette={palette} />
                  )}
                  <span className="onboarding-theme-name">
                    {t(`settings.appearance.${value}`)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="onboarding-divider" aria-hidden="true" />

        <div className="onboarding-pref-row">
          <span className="onboarding-pref-label">
            <span className="onboarding-pref-icon" aria-hidden="true">
              <PaletteIcon size="md" />
            </span>
            <span>{t("settings.appearance.palette")}</span>
          </span>
          <SegmentedControl
            size="sm"
            label={t("settings.appearance.palette")}
            value={palette}
            onChange={(next) => {
              setPaletteState(next);
              setPalette(next);
            }}
            options={[
              {
                value: "neutral",
                label: t("settings.appearance.palettes.neutral"),
              },
              { value: "warm", label: t("settings.appearance.palettes.warm") },
              {
                value: "contrast",
                label: t("settings.appearance.palettes.contrast"),
              },
            ]}
          />
        </div>

        <OnboardingPup />
      </div>
    </div>
  );

  const connectionContent = adding ? (
    <div className="onboarding-stage onboarding-stage-subview">
      <div className="onboarding-card onboarding-subview-card">
        <header className="onboarding-subview-head">
          <IconButton
            size="sm"
            label={t("common.back")}
            disabled={savingProvider}
            onClick={() => setAdding(undefined)}
          >
            <ArrowLeft size="md" />
          </IconButton>
          <div className="onboarding-subview-copy">
            <h1 ref={heading} tabIndex={-1}>
              {adding.kind === "edit"
                ? t("onboarding.editProvider")
                : adding.kind === "preset"
                  ? LOCAL_MODEL_PROVIDERS[adding.preset].name
                  : t("onboarding.addProvider")}
            </h1>
          </div>
        </header>
        <CustomProviderForm
          settings={adding.kind === "edit" ? adding.settings : undefined}
          initialProvider={
            adding.kind === "preset"
              ? LOCAL_MODEL_PROVIDERS[adding.preset]
              : undefined
          }
          initialFocus={adding.kind === "preset" ? "baseUrl" : "name"}
          onClose={() => setAdding(undefined)}
          onSavingChange={setSavingProvider}
          onSaved={(saved) => {
            setAdding(undefined);
            completed(saved.id);
          }}
        />
      </div>
    </div>
  ) : connection ? (
    <div className="onboarding-stage onboarding-stage-subview">
      <div className="onboarding-card onboarding-subview-card">
        <header className="onboarding-subview-head">
          <IconButton
            size="sm"
            label={t("common.back")}
            disabled={busy}
            onClick={() => setConnection(undefined)}
          >
            <ArrowLeft size="md" />
          </IconButton>
          <ProviderMark
            id={connection.provider.id}
            preset={connection.provider.preset}
          />
          <div className="onboarding-subview-copy">
            <h1 ref={heading} tabIndex={-1}>
              {t("onboarding.connectProvider", {
                name: connection.provider.name,
              })}
            </h1>
            <p className="onboarding-subview-meta">
              {connection.method === "oauth"
                ? t("providers.finishInBrowser")
                : t("onboarding.keyLocal")}
            </p>
          </div>
        </header>
        <div className="onboarding-auth">
          <ActiveProviderAuth
            key={`${connection.provider.id}:${connection.method}`}
            provider={connection.provider}
            method={connection.method}
            inline
            onBack={() => setConnection(undefined)}
            onCompleted={() => completed(connection.provider.id)}
            onFailed={(message) => {
              failedAction.current = () =>
                connect(connection.provider, connection.method);
              setConnection(undefined);
              setError(message);
            }}
          />
        </div>
      </div>
    </div>
  ) : (
    <div className="onboarding-stage onboarding-stage-connect">
      <header className="onboarding-connect-head">
        <IconButton
          size="sm"
          label={t("common.back")}
          disabled={busy}
          onClick={() => navigate("welcome")}
        >
          <ArrowLeft size="md" />
        </IconButton>
        <h1 ref={heading} tabIndex={-1}>
          {t("onboarding.chooseProvider")}
        </h1>
        <span className="onboarding-head-spacer" aria-hidden="true" />
      </header>

      <OnboardingAgents
        busy={busy}
        models={catalog.models}
        selectedAgent={activeAgent}
        onSelectAgent={selectAgent}
        loadingRuntimes={catalog.loadingRuntimes}
        onBusyChange={setSavingAgent}
      >
        <ProviderPicker
          providers={languageProviders}
          loading={loadingProviders}
          busy={busy}
          activeProviderId={
            activeAgent === "pi" ? agentModel?.provider : undefined
          }
          onChoose={(provider, method) =>
            void run(() => connect(provider, method))
          }
          onSelectConnected={(provider) => {
            if (provider.enabled === false) {
              void run(() => connect(provider, "api_key"));
              return;
            }
            selectAgent("pi");
            setConnectedProvider(provider.id);
            setSelectedModels((value) => ({ ...value, pi: undefined }));
          }}
          onChooseLocal={(preset) => {
            selectAgent("pi");
            setAdding({ kind: "preset", preset });
          }}
          onAdd={() => {
            selectAgent("pi");
            setAdding({ kind: "custom" });
          }}
        />
      </OnboardingAgents>

      {agentModel ? (
        <ReadyModel
          models={agentModels}
          model={agentModel}
          busy={busy}
          onChange={(next) => {
            setSelectedModels((value) => ({ ...value, [activeAgent]: next }));
            setError(undefined);
            failedAction.current = undefined;
          }}
        />
      ) : null}

      {catalog.loadingRuntimes?.length ? (
        <p className="onboarding-subtle-status" role="status">
          <Spinner size="xs" aria-hidden="true" />
          {t("onboarding.loadingAgentModels")}
        </p>
      ) : null}
    </div>
  );

  return (
    <main
      className={`onboarding onboarding-${step}${adding ? " onboarding-custom" : ""}`}
      data-resolved-appearance={resolvedAppearance}
      aria-label={t("onboarding.welcome")}
      aria-busy={busy}
    >
      <WindowDragRegion />
      {replaying && onClose ? (
        <div className="onboarding-close">
          <IconButton
            size="sm"
            label={t("common.close")}
            disabled={busy}
            onClick={onClose}
          >
            <X size="md" />
          </IconButton>
        </div>
      ) : null}

      <div key={`content-${step}`} className="onboarding-content">
        {step === "welcome" ? welcomeContent : connectionContent}

        {error ||
        loadError ||
        (step === "connect" && !inSubview && providerError) ? (
          <div className="onboarding-feedback">
            <p className="onboarding-error" role="alert">
              {error ?? loadError ?? providerError}
            </p>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setError(undefined);
                if (failedAction.current) void run(failedAction.current);
                else {
                  setPhase("loading");
                  setRefresh((value) => value + 1);
                }
              }}
            >
              {t("common.retry")}
            </Button>
          </div>
        ) : null}
      </div>

      {!inSubview ? (
        <footer key={`footer-${step}`} className="onboarding-footer">
          {step === "welcome" ? (
            <PrimaryAction
              disabled={busy}
              loading={running}
              onClick={() => navigate("connect")}
            >
              {t("onboarding.continue")}
            </PrimaryAction>
          ) : (
            <>
              <PrimaryAction
                disabled={busy || !agentModel}
                loading={running}
                onClick={finishSetup}
              >
                {t("onboarding.enterStudio")}
              </PrimaryAction>
              {!model ? (
                <Button
                  variant="ghost"
                  className="onboarding-skip-button"
                  disabled={busy}
                  onClick={() => void run(() => onFinish("skipped"))}
                >
                  {t("onboarding.skipStep")}
                </Button>
              ) : null}
            </>
          )}
        </footer>
      ) : null}

      <nav
        className="onboarding-progress"
        aria-label={t("onboarding.gettingStarted")}
      >
        {STEPS.map((target, index) => (
          <button
            key={target}
            className={step === target ? "is-current" : undefined}
            type="button"
            aria-label={t("onboarding.step", {
              number: index + 1,
              title: t(
                target === "welcome"
                  ? "onboarding.welcomeStep"
                  : "onboarding.providerStep",
              ),
            })}
            aria-current={step === target ? "step" : undefined}
            disabled={busy}
            onClick={() => navigate(target)}
          />
        ))}
      </nav>
    </main>
  );
}

/**
 * PawKit primary button: single accent, tactile 0.97 squish on press,
 * and width-locked spinner while loading.
 */
function PrimaryAction({
  disabled,
  loading,
  onClick,
  children,
}: {
  disabled: boolean;
  loading: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      className="onboarding-cta"
      disabled={disabled}
      aria-busy={loading || undefined}
      onClick={onClick}
    >
      <span
        className={
          loading ? "onboarding-cta-label is-loading" : "onboarding-cta-label"
        }
      >
        {children}
      </span>
      {loading ? (
        <span className="onboarding-cta-spinner" aria-hidden="true">
          <Spinner size="sm" />
        </span>
      ) : null}
    </button>
  );
}

/** Tiny wireframe of the real studio (sidebar + canvas sheet), styled by tokens.css. */
function StudioWireframe({
  appearance,
  palette,
}: {
  appearance: "light" | "dark";
  palette: Palette;
}) {
  return (
    <span
      className="onboarding-wireframe"
      data-appearance={appearance}
      data-palette={palette}
      aria-hidden="true"
    >
      <span className="onboarding-wireframe-rail">
        <i />
        <i />
        <i />
      </span>
      <span className="onboarding-wireframe-sheet">
        <i />
        <i />
        <b />
      </span>
    </span>
  );
}

function ProviderMark({ id, preset }: { id: string; preset?: string }) {
  const icon =
    (preset ? PROVIDER_ICONS[preset] : undefined) ?? PROVIDER_ICONS[id];
  return icon ? (
    <span
      className={`settings-provider-mark is-${icon.tone}`}
      aria-hidden="true"
    >
      <img src={icon.src} alt="" />
    </span>
  ) : (
    <span className="settings-provider-mark is-fallback" aria-hidden="true">
      <Server size="md" />
    </span>
  );
}

function ReadyModel({
  models,
  model,
  busy,
  onChange,
}: {
  models: AgentModelCatalog["models"];
  model: AgentModelCatalog["models"][number];
  busy: boolean;
  onChange: (model: AgentModelCatalog["models"][number]) => void;
}) {
  return (
    <div className="onboarding-ready">
      <span className="onboarding-ready-label">
        <ProviderMark id={model.provider} />
        <span>{t("onboarding.defaultModel")}</span>
      </span>
      <span className="onboarding-ready-control">
        {models.length > 1 ? (
          <span className="onboarding-model-select">
            <CanvasChipSelect
              label={t("onboarding.defaultModel")}
              value={`${model.provider}/${model.id}`}
              disabled={busy}
              options={models.map((item) => ({
                value: `${item.provider}/${item.id}`,
                label: item.name,
                group: item.providerName,
              }))}
              onChange={(value) => {
                const next = models.find(
                  (item) => `${item.provider}/${item.id}` === value,
                );
                if (next) onChange(next);
              }}
            />
          </span>
        ) : (
          <strong>{model.name}</strong>
        )}
      </span>
    </div>
  );
}

function ProviderPicker({
  providers,
  loading,
  busy,
  activeProviderId,
  onChoose,
  onSelectConnected,
  onChooseLocal,
  onAdd,
}: {
  providers: ProviderSummary[];
  loading: boolean;
  busy: boolean;
  activeProviderId?: string;
  onChoose: (provider: ProviderSummary, method: ModelAuthMethod) => void;
  onSelectConnected: (provider: ProviderSummary) => void;
  onChooseLocal: (preset: LocalModelProviderId) => void;
  onAdd: () => void;
}) {
  const [query, setQuery] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const catalog = withLocalModelProviders(providers);
  const normalizedQuery = query.trim().toLowerCase();
  const filtering = Boolean(normalizedQuery);
  const visible = catalog.filter((provider) =>
    `${provider.name} ${provider.id} ${provider.preset ?? ""}`
      .toLowerCase()
      .includes(normalizedQuery),
  );
  const { connected, popular, local, more } = groupProviders(visible, {
    isConnected: chatConnected,
    isFree: () => false,
    isLocal: isLocalModelProvider,
  });
  const featured = [...connected, ...popular, ...local];
  const ordered = [...featured, ...more];
  const hasMore = !filtering && featured.length > 0 && more.length > 0;
  const shown = hasMore && !moreOpen ? featured : ordered;

  const renderRow = (provider: ProviderSummary) => {
    const isConnected = chatConnected(provider);
    const localPreset =
      !provider.custom && !isConnected && isLocalModelProvider(provider)
        ? provider.preset
        : undefined;
    const isSelected = Boolean(isConnected && activeProviderId === provider.id);

    return (
      <div className="onboarding-list-item" data-fluid-row key={provider.id}>
        <div
          className={`onboarding-row${isSelected ? " is-selected" : ""}`}
          role="group"
          aria-label={provider.name}
        >
          {isConnected && provider.enabled !== false ? (
            <button
              type="button"
              className="onboarding-row-main"
              aria-label={provider.name}
              aria-pressed={isSelected}
              disabled={busy}
              onClick={() => onSelectConnected(provider)}
            >
              <ProviderMark id={provider.id} preset={provider.preset} />
              <span className="onboarding-row-copy">
                <strong className="onboarding-row-title">
                  {provider.name}
                </strong>
              </span>
            </button>
          ) : (
            <div className="onboarding-row-info">
              <ProviderMark id={provider.id} preset={provider.preset} />
              <span className="onboarding-row-copy">
                <strong className="onboarding-row-title">
                  {provider.name}
                </strong>
                {localPreset ? (
                  <small className="onboarding-row-meta is-muted">
                    {t("onboarding.localModel")}
                  </small>
                ) : null}
              </span>
            </div>
          )}

          <div className="onboarding-row-actions">
            {isConnected ? (
              <IconButton
                size="sm"
                className="onboarding-icon-button"
                label={
                  provider.enabled === false
                    ? t("common.enable")
                    : t("providers.status.connected")
                }
                disabled={busy || provider.enabled !== false}
                onClick={() => onSelectConnected(provider)}
              >
                {provider.enabled === false ? (
                  <Plug size="md" aria-hidden="true" />
                ) : (
                  <Check
                    size="md"
                    className="onboarding-connected"
                    aria-hidden="true"
                  />
                )}
              </IconButton>
            ) : localPreset ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => onChooseLocal(localPreset)}
              >
                {t("onboarding.configure")}
              </Button>
            ) : provider.custom ? (
              <IconButton
                size="sm"
                className="onboarding-icon-button"
                label={t("onboarding.configure")}
                disabled={busy}
                onClick={() => onChoose(provider, "api_key")}
              >
                <Settings size="md" aria-hidden="true" />
              </IconButton>
            ) : (
              provider.methods.map((method) => (
                <Button
                  key={method.type}
                  size="sm"
                  variant="secondary"
                  icon={
                    method.type === "oauth" ? (
                      <LogIn size="sm" />
                    ) : (
                      <Key size="sm" />
                    )
                  }
                  disabled={busy}
                  onClick={() => onChoose(provider, method.type)}
                >
                  {method.type === "oauth"
                    ? t("common.signIn")
                    : t("providers.apiKey")}
                </Button>
              ))
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <section
      className="onboarding-section onboarding-picker"
      aria-label={t("onboarding.providers")}
    >
      <div className="onboarding-section-head">
        <span className="onboarding-section-title">
          {t("onboarding.providers")}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus size="sm" />}
          aria-label={t("onboarding.addCustomProvider")}
          disabled={busy}
          onClick={onAdd}
        >
          {t("providers.custom")}
        </Button>
      </div>

      <label className="onboarding-search">
        <Search size="sm" aria-hidden="true" />
        <input
          type="search"
          aria-label={t("providers.search")}
          placeholder={t("onboarding.searchProviders")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      <div className="onboarding-card onboarding-provider-card">
        {loading ? (
          <p className="onboarding-card-status" role="status">
            <Spinner size="sm" />
            {t("onboarding.loadingProviders")}
          </p>
        ) : shown.length > 0 ? (
          <FluidList className="onboarding-provider-list">
            {shown.map(renderRow)}
            {hasMore && !moreOpen ? (
              <button
                type="button"
                className="onboarding-more-providers"
                onClick={() => setMoreOpen(true)}
              >
                <span>
                  {t("providers.group.more")} <small>({more.length})</small>
                </span>
                <ChevronDown size="sm" aria-hidden="true" />
              </button>
            ) : null}
          </FluidList>
        ) : (
          <p className="onboarding-card-empty">{t("onboarding.noProviders")}</p>
        )}
      </div>
    </section>
  );
}

/** Most launches pass through this in well under a second, so it has no words to read. */
export function OnboardingLoading() {
  return (
    <main
      className="onboarding-pending"
      aria-busy="true"
      aria-label={t("onboarding.preparing")}
    >
      <WindowDragRegion />
    </main>
  );
}

export function OnboardingLoadError({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  return (
    <main className="onboarding onboarding-load-error">
      <WindowDragRegion />
      <p className="onboarding-error" role="alert">
        {error}
      </p>
      <Button size="sm" variant="secondary" onClick={onRetry}>
        {t("common.retry")}
      </Button>
    </main>
  );
}

/** OpenAI can have an image-only connection, which does not make chat ready. */
function chatConnected(provider: ProviderSummary): boolean {
  return provider.languageConfigured ?? provider.configured;
}

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}
