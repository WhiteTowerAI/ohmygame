import type { NodeProps } from "@xyflow/react";
import type { AssetCanvasFlowNode } from "./asset-canvas-flow.js";
import { OUTPUT_HANDLE } from "./asset-canvas-flow.js";
import { CanvasNodeLabel } from "./canvas-node-label.js";
import { CanvasComposer, CanvasPort } from "./canvas-node-interactions.js";
import { ModelPreview } from "./model-preview.js";
import { LargeModelPlaceholder, useCanvasMedia } from "./asset-canvas-nodes.js";
import { ArrowUp, MousePointer2, Spinner, Plug, Stop, X } from "./icons.js";
import { t } from "./i18n.js";
import { canvasNodeParamValue } from "../shared/canvas-plugin-nodes.js";

// A node a plugin adds to the canvas, drawn as the built-in ones are: its label
// above a frame that shows its one output, a port on each side, and its inputs
// and settings in the form below. A line drawn to it goes to the first input
// that takes it.

export function PluginNode({ data, selected }: Pick<NodeProps<AssetCanvasFlowNode>, "data" | "selected">) {
  const runtime = data.pluginRuntime;
  const definition = runtime?.definition;
  const output = definition?.output ?? runtime?.output;
  const { preview, stageRef, largeModel } = useCanvasMedia(data.assetId, output === "model");
  const values = data.params ?? {};
  const disabled = !definition || runtime?.busy === true;
  const missing = definition?.inputs.some((input) => !input.optional && !runtime?.sources[input.id]?.length) ?? true;
  const ran = Boolean(data.assetId || data.text !== undefined);
  const label = ran ? t("assetCanvas.plugin.runAgain") : t("assetCanvas.plugin.run");
  // Settings an update of the plugin took away are dropped, so the board stays within the settings it can save.
  const set = (key: string, value: string | number | boolean) => runtime?.onChange({ ...Object.fromEntries(Object.entries(values).filter(([name]) => definition?.params.some((param) => param.key === name))), [key]: value });
  const title = definition?.title ?? data.node?.slice(data.node.lastIndexOf(":") + 1) ?? "";
  return (
    <div className={`canvas-node canvas-plugin-node is-${output ?? "text"}${selected ? " is-selected" : ""}`}>
      <CanvasNodeLabel icon={Plug} label={title} details={data.nodeDetails} className={`is-${output ?? "text"}`} />
      <div ref={stageRef} data-alignment-frame className={`canvas-plugin-output${runtime?.generating ? " is-generating" : ""}`}>
        {runtime?.generating ? <div className="canvas-media-empty" role="status"><Spinner size="lg" /><strong>{t("assetCanvas.plugin.running")}</strong></div>
          : data.text !== undefined ? <p className="canvas-plugin-text nowheel">{data.text}</p>
            : largeModel ? <LargeModelPlaceholder {...largeModel} />
            : preview.url && output === "image" ? <img src={preview.url} alt={title} />
              : preview.url && output === "video" ? <video src={preview.url} controls muted className="nodrag" />
                : preview.url && output === "audio" ? <audio src={preview.url} controls className="nodrag" />
                  : preview.url && output === "model" ? <ModelPreview source={preview.url} label={title} minHeight={200} interactive={false} />
                    : !definition && !data.assetId ? null
                      : <div className="canvas-media-empty"><Plug size={28} /><span>{data.assetId ? t("assetCanvas.loadingAsset") : t("assetCanvas.plugin.noOutput")}</span></div>}
      </div>
      {!definition && runtime ? <p className="canvas-plugin-off">{t("assetCanvas.plugin.off")}</p> : null}
      {runtime?.error ? <p className="canvas-plugin-error" role="alert">{runtime.error}</p> : null}
      <CanvasPort className="canvas-plugin-port" type="target" />
      <CanvasPort className="canvas-plugin-port" id={OUTPUT_HANDLE} type="source" />
      {data.panelOpen && definition ? <div className="canvas-node-auxiliary"><CanvasComposer className="canvas-media-composer canvas-plugin-composer nodrag nowheel">
        <div className="canvas-plugin-description"><small>{definition.pluginName}</small>{definition.description ? <span>{definition.description}</span> : null}</div>
        {definition.inputs.length ? <div className="canvas-plugin-inputs" role="group" aria-label={t("assetCanvas.plugin.inputs")}>
          {definition.inputs.map((input) => {
            const sources = runtime?.sources[input.id] ?? [];
            return <div key={input.id} className="canvas-plugin-input">
              <span className="canvas-plugin-input-title">{input.title}{input.optional ? <small>{t("assetCanvas.plugin.optional")}</small> : null}</span>
              <span className="canvas-plugin-sources">
                {sources.length ? sources.map((source, index) => <span key={`${source.nodeId ?? "library"}:${index}`} className="canvas-plugin-source">
                  <span>{source.name}</span>
                  <button type="button" disabled={disabled} title={t("assetCanvas.plugin.removeInput", { name: source.name })} aria-label={t("assetCanvas.plugin.removeInput", { name: source.name })} onClick={() => runtime?.onRemoveInput(input.id, index)}><X size="xs" /></button>
                </span>) : <span className="canvas-plugin-empty">{t("assetCanvas.plugin.connect", { media: t(`assetCanvas.plugin.media.${input.accepts}`) })}</span>}
              </span>
              {runtime?.onPickInput ? <button type="button" className="canvas-plugin-pick" disabled={disabled} title={t("assetCanvas.plugin.pick", { input: input.title })} aria-label={t("assetCanvas.plugin.pick", { input: input.title })} onClick={() => runtime.onPickInput?.(input.id)}><MousePointer2 size="xs" /></button> : null}
            </div>;
          })}
        </div> : null}
        {definition.params.length ? <div className="canvas-plugin-params" role="group" aria-label={t("assetCanvas.plugin.settings")}>
          {definition.params.map((param) => {
            const value = canvasNodeParamValue(param, Object.hasOwn(values, param.key) ? values[param.key] : undefined);
            return <label key={param.key} className={`canvas-plugin-param is-${param.type}`} title={param.description}>
              <span>{param.title}</span>
              {param.type === "boolean" ? <input className="nokey" type="checkbox" checked={value === true} disabled={disabled} onChange={(event) => set(param.key, event.target.checked)} />
                : param.type === "select" ? <select className="nokey" value={String(value)} disabled={disabled} onChange={(event) => set(param.key, event.target.value)}>
                  {(param.options ?? []).map((option) => <option key={option.value} value={option.value}>{option.title}</option>)}
                </select>
                  : param.type === "number" ? <input className="nokey" type="number" value={String(value)} min={param.minimum} max={param.maximum} disabled={disabled} onChange={(event) => { if (event.target.value !== "") set(param.key, Number(event.target.value)); }} />
                    : <textarea className="nokey" rows={2} maxLength={4000} value={String(value)} disabled={disabled} onChange={(event) => set(param.key, event.target.value)} />}
            </label>;
          })}
        </div> : null}
        <div className="canvas-media-controls">
          {runtime?.generating && runtime.onCancel
            ? <button type="button" title={t("assetCanvas.plugin.cancel")} aria-label={t("assetCanvas.plugin.cancel")} onClick={runtime.onCancel}><Stop size="sm" /></button>
            : <button type="button" title={label} aria-label={label} disabled={disabled || missing || runtime?.generating} onClick={runtime?.onGenerate}>
              {runtime?.generating ? <Spinner size="md" /> : <ArrowUp size="md" />}
            </button>}
        </div>
      </CanvasComposer></div> : null}
    </div>
  );
}
