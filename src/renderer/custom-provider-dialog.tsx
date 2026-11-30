import { usesModel3DPresets } from "../shared/model3d-presets.js";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { AGENT_REASONING_LEVELS, CUSTOM_MODEL_APIS, type DiscoveredProviderModels, type DiscoveredProviderModel, type CustomModelUsages, type CustomProviderDetails, type CustomProviderModel, type SaveCustomProviderRequest, type CustomProviderPreset } from "../shared/contracts.js";
import { defaultModel3DSettings, modelUsageList, modelUsages } from "../shared/custom-models.js";
import { CustomModelUsageFields } from "./custom-model-usage-fields.js";
import { automaticThinkingLevelMap, supportedReasoningLevels } from "../shared/reasoning.js";
import { reasoningLabel } from "./reasoning-label.js";
import { discoverCustomProviderModels, saveCustomProvider } from "./api.js";
import { Spinner, Plus } from "./icons.js";
import { applyDiscoveredLanguageFields, initialCustomThinkingLevelMap, invalidateCustomModelCapabilities, mergeDiscoveredProviderModels, modelError, type ModelRow } from "./custom-provider-models.js";
import { isLocalModelProvider } from "./local-model-providers.js";
import { t } from "./i18n.js";
import { Button, Dialog, Disclosure, Select } from "./ui/index.js";

export const PROVIDER_API_LABELS: Record<string, string> = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Generative AI",
  "google-vertex": "Google Vertex AI",
};

const emptyModel = (provider: Pick<SaveCustomProviderRequest, "api" | "preset">): CustomProviderModel => ({
  id: "", name: "", api: provider.api, contextWindow: 128_000, maxTokens: 16_384,
  reasoning: false, supportsImages: false, usages: isLocalModelProvider(provider) ? { language: true } : {},
});

/** A model someone types an ID for: a 3D model on a 3D service, otherwise a language model. */
export function typedModel(provider: Pick<SaveCustomProviderRequest, "api" | "preset" | "baseUrl">, id: string): CustomProviderModel {
  const usages: CustomModelUsages = usesModel3DPresets(provider.baseUrl, provider.preset)
    ? { "3d": defaultModel3DSettings("standard", provider.preset === "tripo" ? "tripo" : provider.preset === "hyper3d" ? "hyper3d" : "meshy") }
    : { language: true };
  return { ...emptyModel(provider), id, name: id, usages };
}

/**
 * Adds a typed model ID to the rows, chosen. One already listed is chosen
 * instead, taking the typed model's use if it had none.
 */
export function addTypedModel(rows: ModelRow[], model: CustomProviderModel): { rows: ModelRow[] } | { error: string } {
  const error = modelError(model, true);
  if (error) return { error };
  const existing = rows.find((row) => row.model.id === model.id);
  if (!existing) return { rows: [{ model, enabled: true }, ...rows] };
  const listed = modelUsageList(existing.model).length ? existing.model : { ...existing.model, usages: model.usages };
  return { rows: rows.map((row) => row === existing ? { model: listed, enabled: true } : row) };
}

/** Uses other than language get a tag: on a chat service nearly every model is a language model. */
export function usageTags(model: CustomProviderModel): string[] {
  return modelUsageList(model).filter((usage) => usage !== "language").map((usage) => t(`capability.${usage}`));
}

export type CustomProviderField = "name" | "baseUrl" | "api" | "apiKey";

type CustomProviderFormProps = {
  settings?: CustomProviderDetails;
  initialProvider?: Pick<SaveCustomProviderRequest, "name" | "baseUrl" | "api" | "authentication" | "preset">;
  initialFocus?: CustomProviderField;
  onClose: () => void;
  onSaved: (settings: CustomProviderDetails) => void;
  onSavingChange?: (saving: boolean) => void;
};

export function CustomProviderDialog(props: CustomProviderFormProps) {
  return <CustomProviderForm {...props} modal />;
}

/**
 * A new provider is connected first, then its models are chosen from what the
 * service lists, or typed. Editing a provider changes its connection only; its
 * models are managed on its page.
 */
export function CustomProviderForm({ settings, initialProvider, initialFocus = "name", onClose, onSaved, onSavingChange, modal = false }: CustomProviderFormProps & { modal?: boolean }) {
  const nameInput = useRef<HTMLInputElement>(null);
  const endpointInput = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const typedInput = useRef<HTMLInputElement>(null);
  // The kit selects are buttons without refs; they are found by id to focus.
  const apiId = useId();
  const authenticationId = useId();
  const closeRef = useRef(onClose);
  const savingRef = useRef(false);
  const discovery = useRef<AbortController | undefined>(undefined);
  const [form, setForm] = useState<SaveCustomProviderRequest>(settings ? { name: settings.name, baseUrl: settings.baseUrl, api: settings.api, authentication: settings.authentication, preset: settings.preset } : initialProvider ?? { name: "", baseUrl: "", api: "openai-completions", authentication: "api_key" });
  const [rows, setRows] = useState<ModelRow[]>(() => {
    const hidden = new Set(settings?.hiddenModelIds);
    return settings?.models.map((model) => ({ model, enabled: !hidden.has(model.id) })) ?? [];
  });
  const [step, setStep] = useState<"connect" | "models">("connect");
  const [query, setQuery] = useState("");
  const [typed, setTyped] = useState("");
  const [lastDiscovery, setLastDiscovery] = useState<DiscoveredProviderModels>();
  const [fetching, setFetching] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string>();
  const usesPresets = usesModel3DPresets(form.baseUrl, form.preset);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  closeRef.current = onClose;
  savingRef.current = saving;

  useEffect(() => {
    const initialInput = initialFocus === "baseUrl" ? endpointInput.current
      : initialFocus === "api" ? document.getElementById(apiId)
      : initialFocus === "apiKey" ? keyInput.current ?? document.getElementById(authenticationId)
      : nameInput.current;
    initialInput?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!savingRef.current) closeRef.current();
    };
    // The dialog traps focus, closes on Escape and returns focus itself.
    if (!modal) window.addEventListener("keydown", keyboard, true);
    return () => { discovery.current?.abort(); window.removeEventListener("keydown", keyboard, true); };
  }, []);

  // The models step starts in its list's search, or in the ID field when nothing is listed.
  useEffect(() => { if (step === "models" && !rows.length) typedInput.current?.focus(); }, [step]);

  function cancelDiscovery(): void {
    discovery.current?.abort();
    setFetching(false);
  }

  function field<K extends keyof SaveCustomProviderRequest>(key: K, value: SaveCustomProviderRequest[K]): void {
    if (key !== "name") { cancelDiscovery(); setDiscoveryError(undefined); }
    if (key === "api" || key === "baseUrl" || key === "apiKey" || key === "authentication") {
      setRows((current) => current.map((row) => ({ ...row, model: invalidateCustomModelCapabilities(row.model, key === "api" && row.model.api === form.api ? String(value) : row.model.api) })));
    }
    setForm((current) => ({ ...current, [key]: value }));
  }

  function connectionValid(): boolean {
    return Boolean(nameInput.current?.reportValidity() && endpointInput.current?.reportValidity() && (!keyInput.current || keyInput.current.reportValidity()));
  }

  /** Lists the service's models and moves on to choosing them; on failure the error stays here. */
  async function connect(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (savingRef.current || !connectionValid()) return;
    if (settings) { await save(rows); return; }
    cancelDiscovery();
    const controller = new AbortController();
    discovery.current = controller;
    setFetching(true);
    setDiscoveryError(undefined);
    setError(undefined);
    try {
      const loaded = await discoverCustomProviderModels({ baseUrl: form.baseUrl, api: form.api, authentication: form.authentication, apiKey: form.authentication === "api_key" ? form.apiKey : undefined, preset: form.preset }, controller.signal);
      if (controller.signal.aborted) return;
      setLastDiscovery(loaded);
      // Models chosen before going back stay; the rest of an earlier list goes.
      setRows((current) => mergeDiscoveredProviderModels(current.filter((row) => row.enabled), loaded.models, form.baseUrl));
      setQuery("");
      setStep("models");
    } catch (cause) {
      if (!controller.signal.aborted) setDiscoveryError(cause instanceof Error ? cause.message : String(cause));
    } finally { if (!controller.signal.aborted) setFetching(false); }
  }

  function enterModels(): void {
    cancelDiscovery();
    setLastDiscovery(undefined);
    setDiscoveryError(undefined);
    setRows((current) => current.filter((row) => row.enabled));
    setStep("models");
  }

  function addTyped(): void {
    const id = typed.trim();
    if (!id) return;
    const result = addTypedModel(rows, typedModel(form, id));
    if ("error" in result) { setError(result.error); return; }
    setRows(result.rows);
    setTyped("");
    setQuery("");
    setError(undefined);
  }

  function toggle(id: string, enabled: boolean): void {
    setRows((current) => current.map((row) => row.model.id === id ? { ...row, enabled } : row));
    setError(undefined);
  }

  /** Saves every listed model; those not chosen are kept hidden. A typed ID counts without its own Add. */
  async function finish(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (savingRef.current) return;
    const id = typed.trim();
    const result = id ? addTypedModel(rows, typedModel(form, id)) : { rows };
    if ("error" in result) { setError(result.error); typedInput.current?.focus(); return; }
    for (const row of result.rows) {
      const invalid = modelError(row.model, row.enabled);
      if (invalid) { setError(invalid); return; }
    }
    if (id) { setRows(result.rows); setTyped(""); }
    await save(result.rows);
  }

  async function save(saved: ModelRow[]): Promise<void> {
    cancelDiscovery();
    savingRef.current = true;
    setSaving(true);
    onSavingChange?.(true);
    setError(undefined);
    try {
      const result = await saveCustomProvider({
        ...form,
        modelConfigurationVersion: 2,
        apiKey: form.authentication === "api_key" ? form.apiKey : undefined,
        models: saved.map((row) => ({ ...row.model, name: row.model.name.trim() || row.model.id })),
        hiddenModelIds: saved.filter((row) => !row.enabled).map((row) => row.model.id),
      }, settings?.id);
      savingRef.current = false;
      setSaving(false);
      onSavingChange?.(false);
      onSaved(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      savingRef.current = false;
      setSaving(false);
      onSavingChange?.(false);
    }
  }

  const search = query.trim().toLowerCase();
  const listed = rows.filter((row) => !search || `${row.model.id} ${row.model.name}`.toLowerCase().includes(search));
  const pending = typed.trim();
  const chosen = rows.filter((row) => row.enabled).length + (pending && !rows.some((row) => row.enabled && row.model.id === pending) ? 1 : 0);
  const listedCount = lastDiscovery?.models.length ?? 0;

  const formId = useId();
  const choosing = step === "models";
  const title = settings ? t("customProvider.edit")
    : choosing ? t("customProvider.chooseModels", { name: form.name.trim() })
    : initialProvider ? t("customProvider.connect", { name: initialProvider.name }) : t("providers.add");
  const description = settings ? undefined
    : choosing ? listedCount ? t(lastDiscovery?.source === "presets" ? "customProvider.presetsListed" : "customProvider.modelsListed", { count: listedCount }) : t("customProvider.nothingListed")
    : initialProvider ? undefined : t("customProvider.addHint");
  const submitLabel = saving ? t("common.saving")
    : settings ? t("common.saveChanges")
    : choosing ? chosen ? t("customProvider.addModels", { count: chosen }) : initialProvider ? t("providers.action.connect") : t("providers.add")
    : fetching ? usesPresets ? t("common.loading") : t("customProvider.connecting")
    : usesPresets ? t("customProvider.loadPresets") : t("providers.action.connect");
  const busy = saving || (fetching && !choosing);
  const back = choosing ? () => { setStep("connect"); setError(undefined); } : onClose;
  const backLabel = choosing ? t("common.back") : t("common.cancel");

  const connection = <fieldset className="project-settings-section" disabled={saving}>
    <label><span>{t("models.displayName")}</span><input ref={nameInput} value={form.name} onChange={(event) => field("name", event.target.value)} placeholder={t("customProvider.namePlaceholder")} maxLength={100} required autoComplete="off" /></label>
    <label><span>{t("providers.baseUrl")}</span><input ref={endpointInput} type="url" value={form.baseUrl} onChange={(event) => field("baseUrl", event.target.value)} placeholder="https://api.example.com/v1" required autoComplete="off" spellCheck={false} /><small>{t("customProvider.baseUrlHint")}</small></label>
    <div className="project-settings-field-row">
      <label htmlFor={apiId}><span>{t("customProvider.defaultProtocol")}</span><Select id={apiId} label={t("customProvider.defaultProtocol")} value={form.api} onChange={(value) => field("api", value)} options={CUSTOM_MODEL_APIS.map((api) => ({ value: api, label: PROVIDER_API_LABELS[api] ?? api }))} /></label>
      <label htmlFor={authenticationId}><span>{t("customProvider.authentication")}</span><Select<SaveCustomProviderRequest["authentication"]> id={authenticationId} label={t("customProvider.authentication")} value={form.authentication} onChange={(value) => field("authentication", value)} options={[{ value: "api_key", label: t("providers.apiKey") }, { value: "none", label: t("customProvider.noApiKey") }]} /></label>
    </div>
    {form.authentication === "api_key" ? <label><span>{t("providers.apiKey")}</span><input ref={keyInput} type="password" value={form.apiKey ?? ""} onChange={(event) => field("apiKey", event.target.value)} required={!settings || settings.authentication !== "api_key"} placeholder={settings?.authentication === "api_key" ? t("customProvider.keepKeyPlaceholder") : t("customProvider.keyPlaceholder")} autoComplete="new-password" spellCheck={false} /></label> : null}
    {discoveryError ? <div className="custom-provider-connect-error" role="alert">
      <p>{discoveryError}</p>
      <Button size="sm" variant="ghost" onClick={enterModels}>{t("customProvider.enterModels")}</Button>
    </div> : null}
  </fieldset>;

  const models = <div className="custom-provider-pick">
    {lastDiscovery?.warnings?.map((warning) => <p className="custom-provider-hint" role="status" key={warning}>{warning}</p>)}
    {lastDiscovery?.truncated ? <p className="custom-provider-hint" role="status">{t("customProvider.fetchedFirst", { count: listedCount })}</p> : null}
    {rows.length > 8 ? <input className="custom-provider-pick-search" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("models.search")} aria-label={t("models.search")} disabled={saving} autoFocus /> : null}
    {rows.length ? <div className="custom-provider-pick-list" role="group" aria-label={t("customProvider.availableModels")}>
      {listed.map((row) => {
        const usable = modelUsageList(row.model).length > 0;
        const name = row.model.name || row.model.id;
        return <label key={row.model.id} className={`custom-provider-pick-row${usable ? "" : " is-muted"}`} title={usable ? undefined : t("customProvider.needsUseHint")}>
          <input type="checkbox" checked={row.enabled} disabled={saving || !usable} onChange={(event) => toggle(row.model.id, event.target.checked)} />
          <span className="custom-provider-pick-name"><strong>{name}</strong>{name !== row.model.id ? <small>{row.model.id}</small> : null}</span>
          <small>{usable ? usageTags(row.model).join(" · ") : t("customProvider.needsUse")}</small>
        </label>;
      })}
      {!listed.length ? <p className="custom-provider-hint">{t("customProvider.noSearchMatch")}</p> : null}
    </div> : null}
    <div className="custom-provider-add-row">
      <input ref={typedInput} value={typed} onChange={(event) => { setTyped(event.target.value); setError(undefined); }} placeholder={rows.length ? t("customProvider.typeUnlisted") : form.preset === "ollama" ? "qwen3:8b" : t("customProvider.modelIdPlaceholder")} aria-label={t("models.modelId")} maxLength={200} disabled={saving} autoComplete="off" spellCheck={false}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addTyped(); } }} />
      <Button disabled={saving || !pending} onClick={addTyped}><Plus size="sm" />{t("common.add")}</Button>
    </div>
  </div>;

  // One body for both: the dialog puts its buttons in its footer, the inline form keeps its own.
  const body = <div className="custom-provider-dialog-body">
    {choosing ? models : connection}
    {error ? <p className="project-settings-error" role="alert">{error}</p> : null}
  </div>;
  const submit = (event: FormEvent) => void (choosing ? finish(event) : connect(event));
  if (modal) return <Dialog open size="md" title={title} description={description} onClose={() => { if (!savingRef.current) onClose(); }} footer={<>
    <Button disabled={saving} onClick={back}>{backLabel}</Button>
    <Button variant="primary" type="submit" form={formId} className="project-settings-submit" disabled={busy} icon={busy ? <Spinner size="sm" /> : undefined}>{submitLabel}</Button>
  </>}>
    {/* Not .custom-provider-dialog: that older rule caps the width and clips the dialog's scrolling body. */}
    <section className="custom-provider-form-body" aria-label={title}><form id={formId} noValidate onSubmit={submit}>{body}</form></section>
  </Dialog>;
  return <section className="project-settings-dialog custom-provider-dialog custom-provider-form" role="region" aria-label={t("onboarding.customProvider")}>
    <form noValidate onSubmit={submit}>
      {choosing ? <p className="custom-provider-hint">{description}</p> : null}
      {body}
      <footer><button type="button" disabled={saving} onClick={back}>{backLabel}</button><button className="project-settings-submit" type="submit" disabled={busy}>{busy ? <Spinner size="sm" /> : null}{submitLabel}</button></footer>
    </form>
  </section>;
}

export function ModelFields({ model, discovered, preset, onChange, disabled }: { model: CustomProviderModel; discovered?: DiscoveredProviderModel; preset?: CustomProviderPreset; onChange: (model: CustomProviderModel) => void; disabled: boolean }) {
  const usages = modelUsages(model);
  return <fieldset className="project-settings-section" disabled={disabled}>
    <label><span>{t("customProvider.modelDisplayName")}</span><input value={model.name} onChange={(event) => onChange({ ...model, name: event.target.value })} placeholder={model.id || t("customProvider.sameAsId")} maxLength={200} /></label>
    <CustomModelUsageFields usages={usages} preset={preset} modelId={model.id} onChange={(usages) => onChange({ ...model, usages })} />
    {usages.language ? <Disclosure className="custom-provider-advanced" summary={t("customProvider.languageSettings")}><LanguageModelFields model={model} discovered={discovered} onChange={onChange} disabled={disabled} /></Disclosure> : null}
  </fieldset>;
}

function LanguageModelFields({ model, discovered, onChange, disabled }: { model: CustomProviderModel; discovered?: DiscoveredProviderModel; onChange: (model: CustomProviderModel) => void; disabled: boolean }) {
  const field = <K extends keyof CustomProviderModel>(key: K, value: CustomProviderModel[K]) => onChange({
    ...model, [key]: value, automaticFields: model.automaticFields?.filter((field) => field !== key),
  });
  const fieldsToAdopt = discovered?.api === model.api
    ? discovered.reportedFields?.filter((field) => !model.automaticFields?.includes(field)) : undefined;
  const automaticMap = automaticThinkingLevelMap(model.reasoningCapabilities);
  const automaticLevels = supportedReasoningLevels({ reasoning: true, thinkingLevelMap: automaticMap });
  const effectiveMap = { ...automaticMap, ...model.thinkingLevelMap };
  const levels = supportedReasoningLevels({ reasoning: true, thinkingLevelMap: effectiveMap });
  return <fieldset className="project-settings-section" disabled={disabled}>
    <label><span>{t("customProvider.languageProtocol")}</span><select value={model.api} onChange={(event) => onChange(invalidateCustomModelCapabilities(model, event.target.value))}>{CUSTOM_MODEL_APIS.map((api) => <option key={api} value={api}>{PROVIDER_API_LABELS[api]}</option>)}</select></label>
    <label><span>{t("customProvider.languageBaseUrl")}</span><input type="url" value={model.baseUrl ?? ""} onChange={(event) => onChange({ ...invalidateCustomModelCapabilities(model), baseUrl: event.target.value || undefined })} placeholder={t("customProvider.useProviderBaseUrl")} /></label>
    <div className="project-settings-field-row">
      <label><span>{t("models.contextWindow")}</span><input type="number" min={1} max={100_000_000} step={1} value={model.contextWindow} onChange={(event) => field("contextWindow", Number(event.target.value))} required /></label>
      <label><span>{t("models.maxOutputTokens")}</span><input type="number" min={1} max={model.contextWindow} step={1} value={model.maxTokens} onChange={(event) => field("maxTokens", Number(event.target.value))} required /></label>
    </div>
    <div className="custom-provider-capabilities"><label><input type="checkbox" checked={model.reasoning} onChange={(event) => field("reasoning", event.target.checked)} />{t("models.reasoning")}</label><label><input type="checkbox" checked={model.supportsImages} onChange={(event) => field("supportsImages", event.target.checked)} />{t("models.imageInput")}</label></div>
    {discovered && fieldsToAdopt?.length ? <button className="settings-secondary-button" type="button" onClick={() => {
      const automaticFields = [...(model.automaticFields ?? []), ...fieldsToAdopt];
      onChange(applyDiscoveredLanguageFields({ ...model, automaticFields }, discovered));
    }}>{t("customProvider.useFetchedCapabilities")}</button> : null}
    {model.reasoning ? <Disclosure className="custom-provider-advanced" summary={t("customProvider.reasoningSettings")}>
      {model.api === "anthropic-messages" && <label><span>{t("customProvider.thinkingMode")}</span><select value={model.thinkingMode ?? "automatic"} onChange={(event) => field("thinkingMode", event.target.value as CustomProviderModel["thinkingMode"])}>
        <option value="automatic">{t("customProvider.automatic")}</option><option value="adaptive">{t("customProvider.adaptiveThinking")}</option><option value="budget">{t("customProvider.budgetThinking")}</option>
      </select></label>}
      <label><span>{t("customProvider.reasoningLevels")}</span><select value={model.thinkingLevelMap ? "custom" : "automatic"} onChange={(event) => field("thinkingLevelMap", event.target.value === "automatic" ? undefined : initialCustomThinkingLevelMap(model))}><option value="automatic">{t("customProvider.automatic")}</option><option value="custom">{t("models.filter.custom")}</option></select></label>
      {model.thinkingLevelMap ? <>
        <p className="custom-provider-hint">{t("customProvider.levelsHint")}</p>
        <div className="custom-provider-reasoning-levels">
          {AGENT_REASONING_LEVELS.map((level) => <div className="custom-provider-reasoning-row" key={level}>
            <label><input type="checkbox" checked={levels.includes(level)} onChange={(event) => field("thinkingLevelMap", { ...model.thinkingLevelMap, [level]: event.target.checked ? automaticMap?.[level] ?? (level === "off" ? "none" : level) : null })} />{reasoningLabel(level)}</label>
            <input aria-label={t("customProvider.levelParameter", { level: reasoningLabel(level) })} value={levels.includes(level) ? effectiveMap[level] ?? (level === "off" ? "none" : level) : ""} disabled={!levels.includes(level)} maxLength={100} spellCheck={false} autoComplete="off" placeholder={level === "off" ? "none" : level} onChange={(event) => field("thinkingLevelMap", { ...model.thinkingLevelMap, [level]: event.target.value })} />
          </div>)}
        </div>
      </> : <p className="custom-provider-hint">{automaticLevels.map(reasoningLabel).join(" · ")}{model.reasoningCapabilities?.source === "provider" ? t("customProvider.fromProvider") : model.reasoningCapabilities?.source === "catalog" ? t("customProvider.fromCatalog") : t("customProvider.defaultLevels")}</p>}
    </Disclosure> : null}
  </fieldset>;
}
