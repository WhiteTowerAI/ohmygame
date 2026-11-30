import { useEffect, useState } from "react";
import type { CustomProviderDetails, CustomProviderModel, DiscoveredProviderModels, ModelRef } from "../shared/contracts.js";
import { modelUsageList } from "../shared/custom-models.js";
import { discoverCustomProviderModels, listModels, saveCustomProvider } from "./api.js";
import { addTypedModel, ModelFields, typedModel, usageTags } from "./custom-provider-dialog.js";
import { mergeDiscoveredProviderModels, modelError, type ModelRow } from "./custom-provider-models.js";
import { ChevronDown, Pencil, Plus, RefreshCw } from "./icons.js";
import { t } from "./i18n.js";
import { Button, IconButton, Input, SearchInput } from "./ui/index.js";

/**
 * A custom provider's models, laid out as a built-in provider's: the shown
 * ones, then the others. Refreshing lists new models hidden; each model's
 * pencil opens its use, name and limits. Every change saves the provider.
 */
export function CustomProviderModels({ settings, disabled = false, onSaved }: { settings: CustomProviderDetails; disabled?: boolean; onSaved: (settings: CustomProviderDetails) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<CustomProviderModel>();
  const [othersOpen, setOthersOpen] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredProviderModels>();
  const [defaultModel, setDefaultModel] = useState<ModelRef>();
  // A model switched on or off stays where it was listed until the page changes, so it doesn't jump away.
  const [placed, setPlaced] = useState<ReadonlyMap<string, boolean>>(new Map());
  useEffect(() => {
    let active = true;
    // Only marks the default; the list works without it.
    void listModels().then((catalog) => { if (active) setDefaultModel(catalog.defaultModel); }).catch(() => undefined);
    return () => { active = false; };
  }, [settings.id]);

  const hidden = new Set(settings.hiddenModelIds);
  const rows: ModelRow[] = settings.models.map((model) => ({ model, enabled: !hidden.has(model.id) }));
  const locked = disabled || busy;

  async function save(next: ModelRow[]): Promise<boolean> {
    setBusy(true);
    setError(undefined);
    try {
      const { id, ...provider } = settings;
      onSaved(await saveCustomProvider({
        ...provider, modelConfigurationVersion: 2,
        models: next.map((row) => row.model), hiddenModelIds: next.filter((row) => !row.enabled).map((row) => row.model.id),
      }, id));
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally { setBusy(false); }
  }

  async function refresh(): Promise<void> {
    setBusy(true);
    setError(undefined);
    setStatus([]);
    try {
      const loaded = await discoverCustomProviderModels({ providerId: settings.id, baseUrl: settings.baseUrl, api: settings.api, authentication: settings.authentication, preset: settings.preset });
      const merged = mergeDiscoveredProviderModels(rows, loaded.models, settings.baseUrl);
      const added = merged.length - rows.length;
      setDiscovered(loaded);
      if (await save(merged)) {
        setStatus([...(loaded.warnings ?? []), ...(loaded.truncated ? [t("customProvider.fetchedFirst", { count: loaded.models.length })] : []), added ? t("models.newModels", { count: added }) : t("models.noNewModels")]);
        if (added) setOthersOpen(true);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }

  async function add(): Promise<void> {
    const id = typed.trim();
    if (!id) return;
    const result = addTypedModel(rows, typedModel(settings, id));
    if ("error" in result) { setError(result.error); return; }
    if (await save(result.rows)) { setTyped(""); setAdding(false); setQuery(""); }
  }

  function toggle(row: ModelRow, enabled: boolean): void {
    setPlaced((current) => current.has(row.model.id) ? current : new Map(current).set(row.model.id, row.enabled));
    void save(rows.map((item) => item === row ? { ...row, enabled } : item));
  }

  async function saveModel(row: ModelRow, model: CustomProviderModel): Promise<void> {
    const named = { ...model, name: model.name.trim() || model.id };
    // Giving a model with no use its first one is how it's taken into use.
    const enabled = row.enabled || (!modelUsageList(row.model).length && modelUsageList(named).length > 0);
    const invalid = modelError(named, enabled);
    if (invalid) { setError(invalid); return; }
    if (await save(rows.map((item) => item === row ? { model: named, enabled } : item))) setEditing(undefined);
  }

  async function remove(row: ModelRow): Promise<void> {
    if (await save(rows.filter((item) => item !== row))) setEditing(undefined);
  }

  const search = query.trim().toLowerCase();
  const matches = (row: ModelRow) => !search || `${row.model.id} ${row.model.name}`.toLowerCase().includes(search);
  const isDefault = (row: ModelRow) => defaultModel?.provider === settings.id && defaultModel.id === row.model.id;
  const listedAsShown = (row: ModelRow) => placed.get(row.model.id) ?? row.enabled;
  const listed = rows.filter((row) => listedAsShown(row) && matches(row));
  const shownRows = [...listed.filter(isDefault), ...listed.filter((row) => !isDefault(row))];
  const otherRows = rows.filter((row) => !listedAsShown(row) && matches(row));
  const shownCount = rows.filter((row) => row.enabled).length;

  const item = (row: ModelRow) => {
    const name = row.model.name || row.model.id;
    const usable = modelUsageList(row.model).length > 0;
    const open = editing?.id === row.model.id;
    return <div className="custom-provider-model" key={row.model.id}>
      <div className={`provider-model-row${row.enabled ? "" : " is-hidden"}`} role="listitem">
        <label>
          <input type="checkbox" checked={row.enabled} disabled={locked || !usable} onChange={(event) => toggle(row, event.target.checked)} aria-label={t("plugins.enableName", { name })} />
          <span className="provider-model-copy"><strong title={name}>{name}</strong>{isDefault(row) ? <small className="provider-model-default">{t("models.default")}</small> : null}{name !== row.model.id ? <small title={row.model.id}>{row.model.id}</small> : null}</span>
        </label>
        {usable ? usageTags(row.model).length ? <span className="custom-model-usage-badges">{usageTags(row.model).map((tag) => <small key={tag}>{tag}</small>)}</span> : null
          : <button type="button" className="custom-provider-set-use" disabled={locked} onClick={() => { setEditing(row.model); setError(undefined); }}>{t("models.setUse")}</button>}
        <IconButton size="sm" className="custom-provider-model-edit" label={t("customProvider.editModel", { id: row.model.id })} aria-expanded={open} disabled={locked} onClick={() => { setEditing(open ? undefined : row.model); setError(undefined); }}><Pencil size="sm" /></IconButton>
      </div>
      {open && editing ? <div className="custom-provider-form-body custom-provider-model-settings" role="group" aria-label={t("customProvider.editModel", { id: row.model.id })}>
        <ModelFields model={editing} discovered={discovered?.models.find((model) => model.id === row.model.id)} preset={settings.preset} onChange={setEditing} disabled={locked} />
        <div className="custom-provider-model-actions">
          <Button size="sm" variant="ghost" className="custom-provider-model-remove" disabled={locked} onClick={() => void remove(row)}>{t("common.delete")}</Button>
          <Button size="sm" disabled={locked} onClick={() => { setEditing(undefined); setError(undefined); }}>{t("common.cancel")}</Button>
          <Button size="sm" variant="primary" disabled={locked} onClick={() => void saveModel(row, editing)}>{t("common.save")}</Button>
        </div>
      </div> : null}
    </div>;
  };

  return <section className="settings-detail-section provider-models" aria-label={t("models.title")}>
    <div className="provider-models-heading">
      <h4>{t("models.title")} <small>{shownCount}</small></h4>
      <div className="provider-models-heading-actions">
        <Button disabled={locked || adding || Boolean(editing)} onClick={() => void refresh()}><RefreshCw size="sm" className={busy ? "spin" : undefined} /><span>{t("models.refresh")}</span></Button>
        <Button disabled={locked || Boolean(editing)} aria-expanded={adding} onClick={() => { setAdding((value) => !value); setError(undefined); }}><Plus size="sm" /><span>{t("models.add")}</span></Button>
      </div>
    </div>
    {adding ? <form className="custom-provider-add-row is-page" onSubmit={(event) => { event.preventDefault(); void add(); }}>
      <Input value={typed} autoFocus disabled={locked} onChange={(event) => { setTyped(event.target.value); setError(undefined); }} placeholder={t("models.addPlaceholder")} aria-label={t("models.modelId")} maxLength={200} autoComplete="off" spellCheck={false}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setAdding(false); } }} />
      <Button disabled={locked} onClick={() => setAdding(false)}>{t("common.cancel")}</Button>
      <Button variant="primary" type="submit" disabled={locked || !typed.trim()}>{t("common.add")}</Button>
    </form> : null}
    {error ? <p className="settings-error" role="alert">{error}</p> : null}
    {status.map((line) => <p className="settings-detail-hint" role="status" key={line}>{line}</p>)}
    {rows.length > 8 ? <div className="provider-models-controls"><SearchInput size="sm" value={query} onChange={setQuery} placeholder={t("models.search")} label={t("models.search")} /></div> : null}
    <div className="provider-models-list custom-provider-model-list" role="list" aria-label={t("models.shownProviderModels")} aria-busy={busy}>
      {shownRows.map(item)}
      {!shownRows.length ? <p className="settings-empty">{!rows.length ? t("models.empty.none") : search ? t("models.empty.noMatch") : t("models.empty.noneShown")}</p> : null}
      {othersOpen ? otherRows.map(item) : null}
    </div>
    {otherRows.length ? <button className="provider-models-hidden-toggle" type="button" aria-expanded={othersOpen} onClick={() => setOthersOpen((value) => !value)}>
      {t("models.hiddenCount", { count: otherRows.length })}<ChevronDown size="xs" aria-hidden="true" />
    </button> : null}
  </section>;
}
