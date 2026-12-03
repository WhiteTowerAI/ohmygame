import {
  AGENT_REASONING_LEVELS,
  IMAGE_ASPECT_RATIOS,
  IMAGE_MAX_REFERENCE_IMAGES,
  IMAGE_RESOLUTIONS,
  VIDEO_ASPECT_RATIOS,
  VIDEO_RESOLUTIONS,
} from "./contracts.js";
import { AUDIO_KINDS, AUDIO_PROMPT_MAX_LENGTH } from "./audio.js";
import { AUDIO_SETTINGS_PROPERTIES } from "./audio-schema.js";
import { EDITOR_LAYOUT_SCHEMA } from "./editor-layout-schema.js";
import { MAX_ANIMATION_ACTIONS, MODEL_3D_MAX_POLYCOUNT, MODEL_3D_MAX_REFERENCE_IMAGES } from "./generation-config.js";
import { CANVAS_IMAGE_PRESETS, CANVAS_MATERIAL_STYLES } from "./canvas-image-presets.js";
import { PIXEL_ART_LEVELS } from "./canvas-pixel-style.js";

export const MAX_ASSET_CANVAS_NODES = 2_000;
export const MAX_TEXT_NODE_REFERENCES = 14;

const position = { type: "object", additionalProperties: false, required: ["x", "y"], properties: { x: { type: "number" }, y: { type: "number" } } } as const;
const size = { type: "number", minimum: 100, maximum: 4096, description: "Text, document, table and group nodes only; other nodes size to their content." } as const;

export const ASSET_CANVAS_EDITOR_LAYOUT_SCHEMA = {
  ...EDITOR_LAYOUT_SCHEMA,
  properties: {
    ...EDITOR_LAYOUT_SCHEMA.properties,
    nodes: {
      ...EDITOR_LAYOUT_SCHEMA.properties.nodes,
      additionalProperties: {
        ...EDITOR_LAYOUT_SCHEMA.properties.nodes.additionalProperties,
        properties: {
          ...EDITOR_LAYOUT_SCHEMA.properties.nodes.additionalProperties.properties,
          width: size,
          height: size,
        },
      },
    },
    fitView: { type: "boolean" },
    view: { const: "canvas" },
  },
} as const;

const id = { type: "string", minLength: 1, maxLength: 120 } as const;
const model = {
  type: "object",
  additionalProperties: false,
  required: ["provider", "id"],
  properties: { provider: id, id },
} as const;
const reference = {
  oneOf: [
    { type: "object", additionalProperties: false, required: ["type", "assetId"], properties: { type: { const: "library" }, assetId: id } },
    { type: "object", additionalProperties: false, required: ["type", "nodeId"], properties: { type: { const: "node" }, nodeId: id } },
  ],
} as const;
const nodeReferences = { type: "array", maxItems: MAX_TEXT_NODE_REFERENCES, uniqueItems: true, items: reference.oneOf[1] } as const;
const node = (type: string, data: object) => ({
  type: "object",
  additionalProperties: false,
  required: ["id", "type", "data"],
  properties: { id, type: { const: type }, position: { ...position, description: "Where the node sits; a node without one is placed beside the others." }, width: size, height: size, parentId: id, title: { type: "string", maxLength: 200 }, description: { type: "string", maxLength: 2000 }, data },
});
const model3DOptions = {
  pose: { enum: ["a-pose", "t-pose"] }, textureModel: id, textureQuality: { enum: ["fast", "standard", "detailed", "extreme"] },
  rigModel: { enum: ["v1.0-20240301", "v2.5-20260210", "v3.0-20260909"] }, rigType: { enum: ["biped", "quadruped", "hexapod", "octopod", "serpentine", "aquatic"] }, animateInPlace: { type: "boolean" },
} as const;
/** What a node asks its model for, by setting. */
const params = (properties: object, required: string[] = []) => ({ type: "object", additionalProperties: false, required, properties, description: "Settings for the node's model." });
const audioProperties = AUDIO_SETTINGS_PROPERTIES;
const nodes = [
  node("group", { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 120 }, pixelStyle: { enum: PIXEL_ART_LEVELS } } }),
  node("table", { type: "object", additionalProperties: false, required: ["tableId"], properties: { tableId: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,100}$" } } }),
  node("file", { type: "object", additionalProperties: false, required: ["path"], properties: { path: { type: "string", minLength: 1, maxLength: 1000, pattern: "^(?!/)(?![A-Za-z]:)(?!.*(?:^|/)\\.{0,2}(?:/|$))(?!.*\\\\).+", description: "Project-relative path of a file that is not a document, table or media asset." }, directory: { const: true, description: "The path is a folder." } } }),
  node("document", { type: "object", additionalProperties: false, required: ["documentId"], properties: { documentId: id, references: nodeReferences } }),
  node("text", {
    type: "object",
    additionalProperties: false,
    required: ["text", "instruction"],
    properties: { text: { type: "string" }, instruction: { type: "string" }, model, params: params({ reasoningLevel: { enum: AGENT_REASONING_LEVELS }, nativeReasoningLevel: { type: "string", minLength: 1, maxLength: 100, description: "A coding agent model's own effort, instead of reasoningLevel." } }), references: nodeReferences },
  }),
  node("image", {
    type: "object",
    additionalProperties: false,
    required: ["prompt", "params", "images"],
    properties: {
      prompt: { type: "string" },
      backgroundRemoval: { const: true },
      presetId: { enum: CANVAS_IMAGE_PRESETS },
      promptExpanded: { type: "boolean" },
      effectBasePrompt: { type: "string" },
      effectColor: { enum: ["original", "ice-blue", "electric-purple", "toxic-green", "gold"] },
      effectRhythm: { enum: ["sample", "quick", "extended"] },
      // compat: since beta.5.11, remove from beta.7 and 2026-12-24. The pixel
      // density earlier versions saved on an image; it is kept for palette checks.
      pixelStyle: { enum: PIXEL_ART_LEVELS },
      actionDescription: { type: "string" },
      materialStyle: { enum: CANVAS_MATERIAL_STYLES },
      sourceInput: { type: "boolean" },
      sourceInputLabel: { type: "string", maxLength: 100 },
      quickReskinMode: { enum: ["person-clothing"] },
      generationMode: { enum: ["character-asset", "continuous-actions", "all-actions"] },
      promptSource: { type: "object", additionalProperties: false, required: ["type", "nodeId"], properties: { type: { const: "node" }, nodeId: id } },
      model,
      params: {
        type: "object", required: ["resolution", "aspectRatio"], maxProperties: 18, propertyNames: { pattern: "^[a-z][a-zA-Z0-9]{0,63}$" },
        properties: { resolution: { enum: IMAGE_RESOLUTIONS }, aspectRatio: { enum: IMAGE_ASPECT_RATIOS } },
        additionalProperties: { type: ["string", "number", "boolean"] },
        description: "resolution and aspectRatio, then the selected model's own settings by key, as inspect_media_models lists them; only those changed from their defaults.",
      },
      images: { type: "array", maxItems: IMAGE_MAX_REFERENCE_IMAGES, items: reference },
      assetId: id,
      exampleImage: { type: "string", maxLength: 100 },
    },
  }),
  node("video", {
    type: "object",
    additionalProperties: false,
    required: ["prompt", "params", "references"],
    properties: {
      prompt: { type: "string" },
      promptSource: { type: "object", additionalProperties: false, required: ["type", "nodeId"], properties: { type: { const: "node" }, nodeId: id } },
      model,
      params: params({ resolution: { enum: VIDEO_RESOLUTIONS }, aspectRatio: { enum: VIDEO_ASPECT_RATIOS }, duration: { type: "integer", minimum: 1, maximum: 30 } }, ["resolution", "aspectRatio", "duration"]),
      references: { type: "array", maxItems: 30, items: reference },
      referenceMode: { enum: ["frame", "reference"] },
      referenceMentions: { type: "object", patternProperties: { "^Image[1-9][0-9]*$": reference }, additionalProperties: false },
      assetId: id,
    },
  }),
  node("audio", {
    type: "object",
    additionalProperties: false,
    required: ["prompt"],
    properties: {
      kind: { enum: [...AUDIO_KINDS] },
      prompt: { type: "string", maxLength: AUDIO_PROMPT_MAX_LENGTH },
      promptSource: { type: "object", additionalProperties: false, required: ["type", "nodeId"], properties: { type: { const: "node" }, nodeId: id } },
      model,
      params: params({
        ...audioProperties,
        // Speech nodes saved fractional speeds.
        speed: { type: "number", minimum: -50, maximum: 100 },
        durationSeconds: { type: "number", minimum: 0.1, maximum: 600 },
        loop: { type: "boolean" },
        instrumental: { type: "boolean" },
      }),
      assetId: id,
    },
  }),
  node("model-3d", {
    type: "object",
    additionalProperties: false,
    required: ["params", "images"],
    properties: {
      model,
      operation: { enum: ["image", "text", "retexture", "remesh"] }, prompt: { type: "string" }, source: reference,
      promptSource: reference.oneOf[1],
      params: params({ targetPolycount: { type: "integer", minimum: 48, maximum: MODEL_3D_MAX_POLYCOUNT }, texture: { type: "boolean" }, pbr: { type: "boolean" }, ...model3DOptions }, ["targetPolycount", "texture", "pbr"]),
      images: { type: "array", maxItems: MODEL_3D_MAX_REFERENCE_IMAGES, items: reference },
      assetId: id,
    },
  }),
  node("animate-3d", {
    type: "object",
    additionalProperties: false,
    required: ["params", "actionIds"],
    properties: {
      source: reference, model,
      params: params({ heightMeters: { type: "number", exclusiveMinimum: 0, maximum: 100 }, ...model3DOptions }, ["heightMeters"]),
      actionIds: { type: "array", maxItems: MAX_ANIMATION_ACTIONS, uniqueItems: true, items: { anyOf: [{ type: "integer", minimum: 0 }, { type: "string", minLength: 1, maxLength: 120 }] } },
      assetId: id,
    },
  }),
  node("plugin", {
    type: "object",
    additionalProperties: false,
    required: ["node", "params", "inputs"],
    properties: {
      node: { type: "string", maxLength: 200, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*/[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*$", description: "publisher/name:node of the plugin's canvas node." },
      params: { type: "object", maxProperties: 16, additionalProperties: false, patternProperties: { "^[a-z][a-zA-Z0-9]{0,63}$": { anyOf: [{ type: "string", maxLength: 4000 }, { type: "number" }, { type: "boolean" }] } } },
      inputs: { type: "object", maxProperties: 8, additionalProperties: false, patternProperties: { "^[a-z][a-zA-Z0-9]{0,63}$": { type: "array", maxItems: MAX_TEXT_NODE_REFERENCES, items: reference } } },
      assetId: id,
      text: { type: "string", maxLength: 100_000 },
    },
  }),
  node("asset", {
    type: "object",
    additionalProperties: false,
    required: ["assetId", "mediaType"],
    properties: { assetId: id, mediaType: { enum: ["image", "video", "audio", "model"] }, examplePrompt: { type: "string" } },
  }),
];

export const ASSET_CANVAS_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["version", "viewport", "nodes", "edges"],
  properties: {
    version: { const: 2 },
    viewport: {
      type: "object",
      additionalProperties: false,
      required: ["width", "height"],
      properties: { width: { type: "integer", minimum: 240, maximum: 8192 }, height: { type: "integer", minimum: 240, maximum: 8192 } },
    },
    nodes: {
      type: "array", maxItems: MAX_ASSET_CANVAS_NODES,
      items: {
        type: "object", required: ["type"],
        properties: { type: { enum: nodes.map((schema) => schema.properties.type.const) } },
        // Skip unrelated node kinds. TypeBox retains detailed field errors in
        // else branches, whereas then branches report only a generic error.
        allOf: nodes.map((schema) => ({
          if: { properties: { type: { not: schema.properties.type } } },
          else: schema,
        })),
      },
    },
    edges: {
      type: "array",
      maxItems: 8_000,
      items: { type: "object", additionalProperties: false, required: ["id", "source", "target"], properties: { id, source: id, target: id, sourceHandle: { type: "string", minLength: 1 } } },
    },
  },
} as const;
