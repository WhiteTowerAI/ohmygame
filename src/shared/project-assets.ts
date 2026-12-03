import { Type } from "typebox";
import type { LibraryAssetOrigin, LibraryAssetPurpose, MediaAsset, Model3DMetadata } from "./contracts.js";

/** A file OhMyGame keeps a record of in `.ohmygame/assets.json`, under an id the canvas refers to it by. */
export interface ProjectAsset {
  name: string;
  /** Workspace-relative, with `/`. */
  path: string;
  description?: string;
  prompt?: string;
  origin?: LibraryAssetOrigin;
  /** A reference, such as an image sent in a conversation, is kept on this computer rather than with the game. */
  purpose?: LibraryAssetPurpose;
  /** A smaller picture of it under `.ohmygame/asset-previews/`. */
  preview?: string;
  /** The asset source result it was added from, `publisher/name:source#item`, so adding it again finds this file. */
  source?: string;
  audio?: MediaAsset["audio"];
  /** What is known of a 3D model; a model saved outside the canvas may record only which way it faces. */
  model3d?: Partial<Model3DMetadata>;
}

export interface ProjectAssets { version: 2; assets: Record<string, ProjectAsset> }

export const PROJECT_ASSET_ID_PATTERN = "^[a-zA-Z0-9_-]{1,120}$";
const RELATIVE_PATH = "^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))(?!.*\\\\).+";

export const PROJECT_ASSETS_SCHEMA = Type.Object({
  version: Type.Literal(2),
  assets: Type.Record(Type.String({ pattern: PROJECT_ASSET_ID_PATTERN }), Type.Object({
    name: Type.String({ minLength: 1, maxLength: 200 }),
    path: Type.String({ minLength: 1, maxLength: 1000, pattern: RELATIVE_PATH }),
    description: Type.Optional(Type.String({ maxLength: 2000 })),
    prompt: Type.Optional(Type.String()),
    origin: Type.Optional(Type.Union(["generated", "uploaded", "workspace", "builtin", "unknown"].map((value) => Type.Literal(value)))),
    purpose: Type.Optional(Type.Union([Type.Literal("asset"), Type.Literal("reference")])),
    preview: Type.Optional(Type.String({ pattern: "^\\.ohmygame/asset-previews/[a-zA-Z0-9][a-zA-Z0-9._-]*\\.(png|jpg)$" })),
    source: Type.Optional(Type.String({ minLength: 1 })),
    audio: Type.Optional(Type.Object({}, { additionalProperties: true })),
    model3d: Type.Optional(Type.Object({
      triangles: Type.Optional(Type.Integer({ minimum: 0 })), textured: Type.Optional(Type.Boolean()), rigged: Type.Optional(Type.Boolean()),
      animations: Type.Optional(Type.Array(Type.String())), forwardAxis: Type.Optional(Type.Union([Type.Literal("+X"), Type.Literal("+Z")])),
      provider: Type.Optional(Type.String()),
      operation: Type.Optional(Type.Union([Type.Literal("image"), Type.Literal("text"), Type.Literal("retexture"), Type.Literal("remesh"), Type.Literal("animate")])),
    }, { additionalProperties: false })),
  }, { additionalProperties: false }), { maxProperties: 10_000 }),
}, { additionalProperties: false });
