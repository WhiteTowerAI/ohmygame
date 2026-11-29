import { usesModel3DPresets } from "../shared/model3d-presets.js";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { AGENT_REASONING_LEVELS, CUSTOM_MODEL_APIS, type DiscoveredProviderModels, type DiscoveredProviderModel, type CustomProviderDetails, type CustomProviderModel, type SaveCustomProviderRequest, type CustomProviderPreset } from "../shared/contracts.js";
import { modelUsageList, modelUsages } from "../shared/custom-models.js";
import { CustomModelUsageFields } from "./custom-model-usage-fields.js";
import { automaticThinkingLevelMap, supportedReasoningLevels } from "../shared/reasoning.js";
import { reasoningLabel } from "./reasoning-label.js";
import { discoverCustomProviderModels, saveCustomProvider } from "./api.js";
import { Spinner, Pencil, Plus, RefreshCw, Search, Trash2 } from "./icons.js";
import { applyDiscoveredLanguageFields, initialCustomThinkingLevelMap, invalidateCustomModelCapabilities, mergeDiscoveredProviderModels, modelError, type ModelRow } from "./custom-provider-models.js";
import { isLocalModelProvider } from "./local-model-providers.js";
import { t } from "./i18n.js";
import { Button, Dialog, Disclosure, IconButton, Select } from "./ui/index.js";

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

export type CustomProviderField = "name" | "baseUrl" | "api" | "apiKey" | "models";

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

export function CustomProviderForm({ settings, initialProvider, initialFocus = "name", onClose, onSaved, onSavingChange, modal = false }: CustomProviderFormProps & { modal?: boolean }) {
  const dialog = useRef<HTMLElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const endpointInput = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  // The kit selects are buttons without refs; they are found by id to focus.
  const apiId = useId();
  const authenticationId = useId();
  const modelSearch = useRef<HTMLInputElement>(null);
  const fetchButton = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onClose);
  const savingRef = useRef(false);
  const discovery = useRef<AbortController | undefined>(undefined);
  const [form, setForm] = useState<SaveCustomProviderRequest>(settings ? { name: settings.name, baseUrl: settings.baseUrl, api: settings.api, authentication: settings.authentication, preset: settings.preset } : initialProvider ?? { name: "", baseUrl: "", api: "openai-completions", authentication: "api_key" });
  const [rows, setRows] = useState<ModelRow[]>(() => {
    const hidden = new Set(settings?.hiddenModelIds);
    return settings?.models.map((model) => ({ model, enabled: !hidden.has(model.id) })) ?? [];
  });
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<string>();
  const [lastDiscovery, setLastDiscovery] = useState<DiscoveredProviderModels>();
  const [fetching, setFetching] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string>();
  const usesPresets = usesModel3DPresets(form.baseUrl, form.preset);
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState<CustomProviderModel>(() => emptyModel(form));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  closeRef.current = onClose;
  savingRef.current = saving;

  useEffect(() => {
    const initialInput = initialFocus === "baseUrl" ? endpointInput.current
      : initialFocus === "api" ? document.getElementById(apiId)
      : initialFocus === "apiKey" ? keyInput.current ?? document.getElementById(authenticationId)
      : initialFocus === "models" ? modelSearch.current ?? fetchButton.current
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

  function cancelDiscovery(): void {
    discovery.current?.abort();
    setFetching(false);
  }

  function field<K extends keyof SaveCustomProviderRequest>(key: K, value: SaveCustomProviderRequest[K]): void {
    if (key !== "name") { cancelDiscovery(); setLastDiscovery(undefined); setDiscoveryError(undefined); }
    if (key === "api" || key === "baseUrl" || key === "apiKey" || key === "authentication") {
      setRows((current) => current.map((row) => ({ ...row, model: invalidateCustomModelCapabilities(row.model, key === "api" && row.model.api === form.api ? String(value) : row.model.api) })));
      setManual((current) => invalidateCustomModelCapabilities(current, key === "api" ? String(value) : current.api));
    }
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function fetchModels(): Promise<void> {
    if (!endpointInput.current?.reportValidity() || (keyInput.current && !keyInput.current.reportValidity())) return;
    cancelDiscovery();
    const controller = new AbortController();
    discovery.current = controller;
    setFetching(true);
    setDiscoveryError(undefined);
    setLastDiscovery(undefined);
    try {
      const loaded = await discoverCustomProviderModels({ providerId: settings?.id, baseUrl: form.baseUrl, api: form.api, authentication: form.authentication, apiKey: form.authentication === "api_key" ? form.apiKey : undefined, preset: form.preset }, controller.signal);
      if (controller.signal.aborted) return;
      setLastDiscovery(loaded);
      setRows((current) => mergeDiscoveredProviderModels(current, loaded.models, form.baseUrl));
    } catch (cause) {
      if (!controller.signal.aborted) setDiscoveryError(cause instanceof Error ? cause.message : String(cause));
    } finally { if (!controller.signal.aborted) setFetching(false); }
  }

  function updateModel(id: string, model: CustomProviderModel): void {
    setRows((current) => current.map((row) => row.model.id === id ? { ...row, model } : row));
    setError(undefined);
  }

  function toggleModels(ids: string[], enabled: boolean): void {
    const matching = new Set(ids);
    setRows((current) => current.map((row) => matching.has(row.model.id) ? { ...row, enabled } : row));
  }

  /** The model typed into the manual form as a row to add, or why it can't be added. */
  function manualRow(): { row: ModelRow } | { error: string } {
    const model = { ...manual, id: manual.id.trim(), name: manual.name.trim() || manual.id.trim() };
    const error = modelError(model, true) ?? (rows.some((row) => row.model.id === model.id) ? t("customProvider.duplicateModel") : undefined);
    return error ? { error } : { row: { model, enabled: true } };
  }

  function addManualModel(): void {
    const manualModel = manualRow();
    if ("error" in manualModel) {
      setError(manualModel.error);
      setManualOpen(true);
      return;
    }
    setRows((current) => [...current, manualModel.row]);
    setManual(emptyModel(form));
    setManualOpen(false);
    setQuery("");
    setError(undefined);
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (savingRef.current) return;
    if (!nameInput.current?.reportValidity() || !endpointInput.current?.reportValidity() || (keyInput.current && !keyInput.current.reportValidity())) return;
    // A model typed into the manual form but not added yet is saved with the rest.
    const manualModel = manual.id.trim() ? manualRow() : undefined;
    if (manualModel && "error" in manualModel) {
      setError(manualModel.error);
      setManualOpen(true);
      return;
    }
    const savedRows = manualModel ? [...rows, manualModel.row] : rows;
    for (const row of savedRows) {
      const invalid = modelError(row.model, row.enabled);
      if (invalid) { setError(invalid); setQuery(""); setEditing(row.model.id); return; }
    }
    const models = savedRows.map((row) => ({ ...row.model, name: row.model.name.trim() || row.model.id }));
    cancelDiscovery();
    savingRef.current = true;
    setSaving(true);
    onSavingChange?.(true);
    setError(undefined);
    try {
      const saved = await saveCustomProvider({
        ...form,
        modelConfigurationVersion: 2,
        apiKey: form.authentication === "api_key" ? form.apiKey : undefined,
        models, hiddenModelIds: savedRows.filter((row) => !row.enabled).map((row) => row.model.id),
      }, settings?.id);
      savingRef.current = false;
      setSaving(false);
      onSavingChange?.(false);
      onSaved(saved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      savingRef.current = false;
      setSaving(false);
      onSavingChange?.(false);
    }
  }

  const search = query.trim().toLowerCase();
  const visibleModels = rows.filter((row) => !search || `${row.model.id} ${row.model.name}`.toLowerCase().includes(search));
  const enabledCount = rows.filter((row) => row.enabled && modelUsageList(row.model).length).length;
  const configuredModels = visibleModels.filter((row) => modelUsageList(row.model).length);
  const allVisibleEnabled = configuredModels.length > 0 && configuredModels.every((row) => row.enabled);

  const formId = useId();
  const title = settings ? t("customProvider.edit") : initialProvider ? t("customProvider.connect", { name: initialProvider.name }) : t("providers.add");
  const submitLabel = saving ? t("common.saving") : settings ? t("common.saveChanges") : initialProvider ? t("providers.action.connect") : t("providers.add");
  // One body for both: the dialog puts its buttons in its footer, the inline form keeps its own.
  const body = <div className="custom-provider-dialog-body">
      <fieldset className="project-settings-section" disabled={saving}>
        <label><span>{t("models.displayName")}</span><input ref={nameInput} value={form.name} onChange={(event) => field("name", event.target.value)} placeholder={t("customProvider.namePlaceholder")} maxLength={100} required autoComplete="off" /></label>
        <label><span>{t("providers.baseUrl")}</span><input ref={endpointInput} type="url" value={form.baseUrl} onChange={(event) => field("baseUrl", event.target.value)} placeholder="https://api.example.com/v1" required autoComplete="off" spellCheck={false} /><small>{t("customProvider.baseUrlHint")}</small></label>
        <div className="project-settings-field-row">
          <label htmlFor={apiId}><span>{t("customProvider.defaultProtocol")}</span><Select id={apiId} label={t("customProvider.defaultProtocol")} value={form.api} onChange={(value) => field("api", value)} options={CUSTOM_MODEL_APIS.map((api) => ({ value: api, label: PROVIDER_API_LABELS[api] ?? api }))} /></label>
          <label htmlFor={authenticationId}><span>{t("customProvider.authentication")}</span><Select<SaveCustomProviderRequest["authentication"]> id={authenticationId} label={t("customProvider.authentication")} value={form.authentication} onChange={(value) => field("authentication", value)} options={[{ value: "api_key", label: t("providers.apiKey") }, { value: "none", label: t("customProvider.noApiKey") }]} /></label>
        </div>
        {form.authentication === "api_key" ? <label><span>{t("providers.apiKey")}</span><input ref={keyInput} type="password" value={form.apiKey ?? ""} onChange={(event) => field("apiKey", event.target.value)} required={!settings || settings.authentication !== "api_key"} placeholder={settings?.authentication === "api_key" ? t("customProvider.keepKeyPlaceholder") : t("customProvider.keyPlaceholder")} autoComplete="new-password" spellCheck={false} /></label> : null}
      </fieldset>
      <section className="custom-provider-model-picker" aria-label={t("customProvider.modelSettings")}>
        <div className="custom-provider-model-heading">
          <h3>{t("models.title")} <small>{t("customProvider.enabledCount", { count: enabledCount })}</small></h3>
          <Button size="sm" ref={fetchButton} disabled={saving || fetching} onClick={() => void fetchModels()}>{fetching ? <Spinner size="sm" /> : <RefreshCw size="sm" />}{fetching ? usesPresets ? t("common.loading") : t("customProvider.fetching") : usesPresets ? t("customProvider.loadPresets") : t("customProvider.fetch")}</Button>
        </div>
        {lastDiscovery?.warnings?.map((warning) => <p className="custom-provider-hint" role="status" key={warning}>{warning}</p>)}
        {discoveryError ? <p className="project-settings-error" role="alert">{discoveryError}</p> : null}
        {lastDiscovery ? <p className="custom-provider-hint" role="status">{t(lastDiscovery.truncated ? "customProvider.fetchedFirst" : lastDiscovery.source === "presets" ? "customProvider.loadedPresets" : "customProvider.fetchedModels", { count: lastDiscovery.models.length })}</p> : null}
        {rows.length ? <>
          <label className="custom-provider-model-search"><Search size="sm" /><input ref={modelSearch} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("models.search")} aria-label={t("models.search")} disabled={saving} /></label>
          {visibleModels.length ? <>
            <label className="custom-provider-select-all"><input type="checkbox" checked={allVisibleEnabled} onChange={(event) => toggleModels(configuredModels.map((row) => row.model.id), event.target.checked)} disabled={saving || !configuredModels.length} />{search ? t("customProvider.enableMatching") : t("customProvider.enableAll")}</label>
            <div className={`custom-provider-model-results${visibleModels.some((row) => row.model.id === editing) ? " is-editing" : ""}`} role="group" aria-label={t("customProvider.availableModels")}>
              {visibleModels.map((row) => <div className="custom-provider-model-item" key={row.model.id}>
                <div className="custom-provider-model-row">
                  <label className="custom-provider-model-choice"><input type="checkbox" aria-label={t("customProvider.enableModel", { name: row.model.name || row.model.id })} checked={row.enabled} onChange={(event) => { toggleModels([row.model.id], event.target.checked); if (event.target.checked && !modelUsageList(row.model).length) setEditing(row.model.id); }} disabled={saving} /><span><strong>{row.model.name || row.model.id}</strong><small>{row.model.id}</small><span className="custom-model-usage-badges">{modelUsageList(row.model).length ? modelUsageList(row.model).map((usage) => <small key={usage}>{t(`capability.${usage}`)}</small>) : <small>{t("models.unassigned")}</small>}</span></span></label>
                  <IconButton size="sm" label={t("common.editName", { name: row.model.name || row.model.id })} aria-expanded={editing === row.model.id} disabled={saving} onClick={() => setEditing((current) => current === row.model.id ? undefined : row.model.id)}><Pencil size="sm" /></IconButton>
                  <IconButton size="sm" label={t("common.removeName", { name: row.model.name || row.model.id })} disabled={saving} onClick={() => { setRows((current) => current.filter((item) => item.model.id !== row.model.id)); if (editing === row.model.id) setEditing(undefined); }}><Trash2 size="sm" /></IconButton>
                </div>
                {editing === row.model.id ? <div className="custom-provider-model-editor" role="group" aria-label={t("customProvider.editModel", { id: row.model.id })}><ModelFields model={row.model} discovered={row.model.baseUrl && row.model.baseUrl !== form.baseUrl ? undefined : lastDiscovery?.models.find((item) => item.id === row.model.id)} preset={form.preset} onChange={(model) => updateModel(row.model.id, model)} disabled={saving} /></div> : null}
              </div>)}
            </div>
          </> : <p className="custom-provider-hint">{t("customProvider.noSearchMatch")}</p>}
        </> : !manualOpen ? <p className="custom-provider-model-empty">{t("customProvider.noModels")}</p> : null}
        <Disclosure variant="section" className="custom-provider-manual" icon={<Plus size="sm" aria-hidden="true" />} summary={t("customProvider.addManually")} open={manualOpen} onOpenChange={setManualOpen}>
          <div className="custom-provider-manual-fields">
            <label><span>{t("models.modelId")}</span><input value={manual.id} onChange={(event) => setManual((current) => ({ ...current, id: event.target.value }))} placeholder={form.preset === "ollama" ? "qwen3:8b" : t("customProvider.modelIdPlaceholder")} maxLength={200} disabled={saving} autoComplete="off" spellCheck={false} /></label>
            <ModelFields model={manual} preset={form.preset} onChange={setManual} disabled={saving || !manual.id.trim()} />
            <Button size="sm" className="custom-provider-manual-add" disabled={saving || !manual.id.trim()} onClick={addManualModel}><Plus size="sm" />{t("models.add")}</Button>
          </div>
        </Disclosure>
      </section>
      {error ? <p className="project-settings-error" role="alert">{error}</p> : null}
    </div>;
  const fields = <form id={formId} noValidate onSubmit={(event) => void submit(event)}>{body}</form>;
  if (modal) return <Dialog open size="lg" title={title} description={settings || initialProvider ? undefined : t("customProvider.addHint")} onClose={() => { if (!savingRef.current) onClose(); }} footer={<>
    <Button disabled={saving} onClick={onClose}>{t("common.cancel")}</Button>
    <Button variant="primary" type="submit" form={formId} className="project-settings-submit" disabled={saving} icon={saving ? <Spinner size="sm" /> : undefined}>{submitLabel}</Button>
  </>}>
    {/* Not .custom-provider-dialog: that older rule caps the width and clips the dialog's scrolling body. */}
    <section ref={dialog} className="custom-provider-form-body" aria-label={title}>{fields}</section>
  </Dialog>;
  return <section ref={dialog} className="project-settings-dialog custom-provider-dialog custom-provider-form" role="region" aria-label={t("onboarding.customProvider")}>
    <form noValidate onSubmit={(event) => void submit(event)}>
      {body}
      <footer><button type="button" disabled={saving} onClick={onClose}>{t("common.cancel")}</button><button className="project-settings-submit" type="submit" disabled={saving}>{saving ? <Spinner size="sm" /> : null}{submitLabel}</button></footer>
    </form>
  </section>;
}

function ModelFields({ model, discovered, preset, onChange, disabled }: { model: CustomProviderModel; discovered?: DiscoveredProviderModel; preset?: CustomProviderPreset; onChange: (model: CustomProviderModel) => void; disabled: boolean }) {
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
