import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CanvasTextComposer, textEffort } from "../src/renderer/canvas-text-composer.js";
import { CanvasNodeReferenceStrip } from "../src/renderer/canvas-node-references.js";
import type { AgentModel } from "../src/shared/contracts.js";

const model: AgentModel = { provider: "openai", providerName: "OpenAI", id: "test", name: "Test", reasoningLevels: ["off", "medium", "high"] };
const props = { models: [model], modelStatus: "ready" as const, defaultModel: model, instruction: "Write", onModel: () => {}, onInstruction: () => {}, onEffort: () => {}, onGenerate: () => {} };

describe("canvas text reasoning", () => {
  it("renders reference thumbnails inside the composer and leaves an empty strip invisible", () => {
    expect(renderToStaticMarkup(<CanvasNodeReferenceStrip references={[]} onRemoveReference={() => {}} />)).toBe("");
    const html = renderToStaticMarkup(<CanvasTextComposer {...props} references={<CanvasNodeReferenceStrip references={[{ nodeId: "brief", type: "text", name: "Brief", text: "Forest adventure" }]} onRemoveReference={() => {}} />} />);
    expect(html).toContain('class="canvas-text-composer nodrag nowheel canvas-composer"');
    expect(html).toContain('class="canvas-media-references" aria-label="Node references"');
    expect(html).toContain('aria-label="Remove Brief"');
    expect(html.indexOf('aria-label="Node references"')).toBeLessThan(html.indexOf('aria-label="Text generation instruction"'));
    expect(html).not.toContain("Connect Text");
  });
  it("uses the configured default and clamps unsupported saved reasoning", () => {
    const defaultHtml = renderToStaticMarkup(<CanvasTextComposer {...props} defaultReasoningLevel="high" />);
    expect(defaultHtml).toContain('title="Text model: OpenAI · Test · High"');
    expect(defaultHtml).toContain('class="model-selector-reasoning-value">High</span>');
    expect(renderToStaticMarkup(<CanvasTextComposer {...props} effort={{ reasoningLevel: "max" }} />)).toContain('aria-description="Reasoning: High"');
  });

  it("hides reasoning for a model with a single supported level", () => {
    expect(renderToStaticMarkup(<CanvasTextComposer {...props} models={[{ ...model, reasoningLevels: ["off"] }]} />)).not.toContain('Reasoning:');
  });

  it("offers a coding agent's model with its own effort, the chat default's when it is the default", () => {
    const codex: AgentModel = { provider: "codex-cli", providerName: "Codex", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoningLevels: [], nativeReasoningLevels: ["low", "medium", "high"], standalone: true };
    const agentProps = { ...props, models: [model, codex], defaultModel: codex };
    const html = renderToStaticMarkup(<CanvasTextComposer {...agentProps} defaultNativeReasoningLevel="high" />);
    expect(html).toContain('title="Text model: Codex · GPT-6.2 Sol · High"');
    // A choice wins over the default's; another model doesn't take the default's effort.
    expect(renderToStaticMarkup(<CanvasTextComposer {...agentProps} defaultNativeReasoningLevel="high" effort={{ nativeReasoningLevel: "medium" }} />)).toContain('aria-description="Reasoning: Medium"');
    expect(renderToStaticMarkup(<CanvasTextComposer {...agentProps} defaultModel={model} model={codex} defaultNativeReasoningLevel="high" />)).toContain('aria-description="Reasoning: Low"');
    expect(textEffort(codex, {}, { defaultModel: codex, defaultNativeReasoningLevel: "high" })).toEqual({ nativeReasoningLevel: "high" });
    expect(textEffort(model, { nativeReasoningLevel: "high" }, { defaultReasoningLevel: "max" })).toEqual({ reasoningLevel: "high" });
  });
});
