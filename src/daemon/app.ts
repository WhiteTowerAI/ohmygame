import { isBrowserUrl } from "../shared/browser.js";
import { QuestionnaireSettingsStore } from "./questionnaire-settings.js";
import { FILE_HISTORY_AUTO_CLEAR_DAYS, FileHistorySettingsStore } from "./file-history-settings.js";
import { migratedAudioSelection, migratedMediaModel, type MediaMigrationState } from "./media-model-migration.js";
import { SettingsWrites } from "./settings-writes.js";
import { PluginSessions } from "./plugin-sessions.js";
import type { BrowserDriver } from "../shared/browser-use.js";
import { CodexImageProvider } from "./agent-runtimes/codex-image-provider.js";
import { inspectPreviewConfiguration } from "./preview-configuration.js";
import { CheckpointConflictError, CheckpointStore } from "./checkpoints.js";
import { GameTuning, GameTuningError } from "./game-tuning.js";
import type { GameTuningScalar } from "../shared/game-tuning.js";
import { ProjectWriteError, ProjectWrites } from "./project-writes.js";
import { registerCheckpointRoutes } from "./checkpoint-routes.js";
import { readWorkspaceNotice, readWorkspaceVersion } from "./workspace-notice.js";
import { createCanvasWatches } from "./canvas-watch.js";
import { readCanvasIndex, withCanvasLock } from "./canvas-workspace.js";
import { validatePreviewSettings } from "../shared/preview-settings.js";
import { previewPageUrl } from "../shared/preview-page.js";
import { PANEL_CAPTURE_SCHEMA, PluginSetupManager, registerPluginSetupRoutes } from "./plugin-setup.js";
import { readPluginIconAsset, readPluginScreenshot, registerPluginIconRoutes } from "./plugin-icons.js";
import { PluginMediaProviders } from "./plugin-media-providers.js";
import { PluginModelProviders } from "./plugin-model-providers.js";
import { pluginAgentDefinitions, pluginAgentIconFile } from "./plugin-agents.js";
import { setPluginAgentDefinitions } from "./agent-runtimes/definitions.js";
import type { EffectiveMcpConfig, McpGuard } from "./plugin-mcp-host.js";
import { sniffImageType } from "./image-format.js";
import { workspaceImageThumbnail } from "./workspace-image-thumbnail.js";
import { registerModelThumbnailRoutes } from "./model-thumbnail-routes.js";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { createReadStream, existsSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { OnboardingStore } from "./onboarding.js";
import type { UpdateOnboardingRequest } from "../shared/onboarding.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, toUSVString } from "node:util";
import { ModelRuntime, SettingsManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from "fastify";
import { daemonLoggerOptions, logFailedRequests } from "./request-log.js";
import { ActivityLog } from "./activity-log.js";
import { AgentNoticeLog } from "./agent-notices.js";
import { diagnosticSection, registerDiagnosticsRoutes } from "./diagnostics.js";
import { registerUsageRoutes, UsageIndex } from "./usage-stats.js";
import { isGamepadKeyMap } from "../shared/preview-input.js";
import { AGENT_REASONING_LEVELS, IMAGE_MAX_REFERENCE_IMAGES, PLUGIN_PREVIEW_DEVICE_PATTERN, PROJECT_TYPE_IDS, PREVIEW_VIEWPORTS, TOOL_IDS, type BuiltinProjectType, type AgentContextUsage, type AgentModel, type AgentModelRef, type AgentReasoningLevel, type AnswerQuestionnaireRequest, type AssetCanvasTextGenerationRequest, type ConversationAgentSettings, type ConversationCapabilities, type ConversationDetail, type CreateConversationRequest, type CreateProjectRequest, type MediaModelDefaults, type ProjectAppearance, type ProjectRunSettings, type ProjectState, type PromptImage, type PromptRequest, type PublishProjectRequest, type RenameConversationRequest, type ReviseLastPromptRequest, ScheduleMessageRequest, type RunImageToolRequest, type RunVideoToolRequest, type RuntimeEvent, type SetConversationFastModeRequest, type SetConversationModelRequest, type SetConversationReasoningRequest, type UpdateAgentDefaultsRequest } from "../shared/contracts.js";
import { findAgentModel, preferredAgentModel } from "../shared/agent-models.js";
import { appWidePluginSuits, buildsWebPreview, isWebRuntimeProjectType, PLUGIN_PROJECT_KINDS, pluginAppliesTo, projectEngaged, projectTypeForCreation, supportsWebPreview, webPreviewSettingsChanged } from "../shared/project-runtime.js";
import { groupThreadItems } from "../shared/turns.js";
import { RuntimeEventBus } from "../shared/events.js";
import { ScheduledMessages } from "./scheduled-messages.js";
import { EXAMPLE_ID_PATTERN } from "../shared/examples.js";
import { PUBLISH_GAME_TITLE_MAX_LENGTH, publicationOf } from "../shared/publish-v1.js";
import { MULTIPLAYER_MANIFEST_SCHEMA } from "@ohmygame/game-sdk/protocol";
import { clampReasoningLevel, parseReasoningLevel, supportedReasoningLevels } from "../shared/reasoning.js";
import { matchesBearerToken } from "./access.js";
import { AgentManager, conversationItems, createPiSession, loadOhMyGameSkills, loadPiSkillCatalog, loadPiSkills, type RuntimeModel, type SessionFactory } from "./agent.js";
import { CHECKPOINT_UNDONE_ENTRY, TURN_END_ENTRY, referencedSnapshots } from "./checkpoint-extension.js";
import { AgentMediaModels } from "./agent-media-models.js";
import { MediaRequests, preferredModel } from "./media-requests.js";
import { createAgentTools, offersGameUse, projectPiToolNames } from "./agent-tools.js";
import { AgentRuntimeService, nativeAgentInstructions } from "./agent-runtimes/service.js";
import { LimitContinuations } from "./limit-continuation.js";
import { LIMIT_RESUME_PROMPT } from "../shared/limit-resume.js";
import { skillFolders } from "./agent-runtimes/skills.js";
import { loadProjectSkills } from "./agent-runtimes/project-skills.js";
import { SkillMarket } from "./skill-market.js";
import { appendSystemPromptForProject } from "./agent-prompts.js";
import { AgentInstructionsError, AgentInstructionsStore, conversationInstructions } from "./agent-instructions.js";
import { BrowserSettingsStore, BrowserStoreError, ProjectBrowserStore } from "./browser-store.js";
import { USER_INSTRUCTIONS_MAX_CHARACTERS, type AgentInstructionsView, type ConversationInstructions } from "../shared/agent-instructions.js";
import { LocalMultiplayerRuntime } from "./local-multiplayer.js";
import { moveLocalGameServices, moveWorkspaceMultiplayer, readWorkspaceMultiplayer } from "./multiplayer-workspace.js";
import { ACCOUNT_RUNTIME_IDS, isAccountRuntimeId, isAccountProfileIds, isAgentRuntimeId, isBuiltInAgentRuntimeId, nativeEffort, type AccountProfileIds, type AgentRuntimeId, type AnswerApprovalRequest } from "../shared/agent-runtimes.js";
import { ConversationManager, sessionDirectory, type StoredConversation } from "./conversations.js";
import { ConversationImageStore } from "./conversation-images.js";
import { OwnedPlaytestDriver } from "./owned-playtest.js";
import { createGameUseTool } from "./playtest-tools.js";
import { ExternalMcpService } from "./external-mcp.js";
import { generateCreativeText, generateDesignDocumentMarkdown, generateDesignTable, generateGameIdea, generateProjectName, ModelAnswerError } from "./text-generation.js";
import { TextModels } from "./text-models.js";
import { ProjectNaming, type ProjectNameGenerator } from "./project-naming.js";
import { resolveCanvasTextReferences } from "./canvas-text-references.js";
import type { CanvasDocumentGenerationRequest, CanvasDocumentDetail } from "../shared/canvas-document.js";
import type { CanvasTableDetail, CanvasTableGenerationRequest } from "../shared/canvas-table.js";
import { registerCanvasRoutes } from "./canvas-routes.js";
import { canvasPluginRunner } from "./canvas-plugin-runner.js";
import { registerAgentRuntimeRoutes } from "./agent-runtime-routes.js";
import { ASSET_NAME_BODY_SCHEMA, readMediaFile, registerMediaRoutes } from "./media-routes.js";
import { PluginLimits } from "./plugin-limits.js";
/** How many files a plugin's pages add to a project's media a minute. */
const PLUGIN_LIBRARY_ADDS_PER_MINUTE = 20;
import { LibrarySources } from "./library-sources.js";
import { AssetSearch } from "./asset-search.js";
import { LIBRARY_UPLOAD_MAX_BYTES } from "../shared/media-files.js";
import { registerProviderSettingsRoutes } from "./provider-settings-routes.js";
import { CanvasError } from "./canvas-workspace.js";
import { classifyLegacyPlugins, exportLegacyBackupZip, moveOver, resolveOmgBinary, writeMigrationGuideMarkdown, type MoveOverInstalledPlugin } from "./move-over.js";
import type { MoveOverUiPrefs } from "../shared/move-over.js";
import { readProjectAssets } from "./project-assets.js";
import { projectToolMedia } from "./canvas-assets.js";
import { gameDesignReference } from "./game-design-context.js";
import { ArtifactBuilder, assertBuildable, PublishError, publishContents, type GameArchive } from "./publish/archive.js";
import { gameServiceUrlFor } from "./publish/game-service.js";
import { isGameAccountConfig, type GameAccountConfig } from "@ohmygame/game-sdk/account-protocol";
import { isCloudConfig } from "@ohmygame/game-sdk/cloud-protocol";
import { promptContextBlock } from "./prompt-context.js";
import { RemotePublisher, RemotePublishError } from "./publish/client.js";
import { registerCommunityRoutes } from "./publish/community-routes.js";
import { LocalPublisher } from "./publish/local.js";
import { LOCAL_DEBUG_ACCESS_TOKEN } from "../shared/local-debug.js";
import { PreviewManager, PreviewCancelledError } from "./preview.js";
import { ProjectAssetError, ProjectManager, projectFolderType, ProjectWorkspaceError, resolveStartupDirectory } from "./projects.js";
import { ExampleError, ExampleStore } from "./examples.js";
import { ModelCatalogRefresh } from "./model-catalog-refresh.js";
import { ModelAuthError, ModelAuthManager } from "./model-auth.js";
import { ModelEndpointSettingsStore } from "./model-endpoint-settings.js";
import { OpenAIImageSettingsStore } from "./openai-image-settings.js";
import { openAIImageConnection, registerOpenAIImageRoutes } from "./openai-image-routes.js";
import { NetworkSettingsService } from "./network-settings.js";
import type { NetworkSettings } from "../shared/network-settings.js";
import { migrateAzureProviderId } from "./azure-provider-migration.js";
import { ProviderModelSettingsStore } from "./provider-model-settings.js";
import { customModelCatalog } from "./custom-model-capabilities.js";
import { CUSTOM_IMAGE_MODEL_APIS, isMediaGenerationOff, MEDIA_MODEL_USAGES, NO_TEXT_MODEL, type MediaModelUsage } from "../shared/contracts.js";
import { Model3DGenerationError, type Model3DGenerator } from "./model3d.js";
import { CloudModelsClient } from "./cloud-models.js";
import { MeshyProvider } from "./meshy-provider.js";
import { MediaProviderKeyStore } from "./media-provider-settings.js";
import { TripoProvider } from "./tripo-provider.js";
import { Hyper3DProvider } from "./hyper3d-provider.js";
import { NativeModel3DRecovery } from "./model3d-native-recovery.js";
import type { CommittedModel3DMigration } from "./model3d-settings-transaction.js";
import { checkModel3DMigrationPackage } from "./model3d-migration-package.js";
import { providerPlugin, reviewedVendorPlugin } from "./vendor-plugins.js";
import type { ImageGenerator } from "./openai-image.js";
import { ProviderImages } from "./provider-images.js";
import { ProviderModels3D } from "./provider-models3d.js";
import { modelUsageList } from "../shared/custom-models.js";
import { ToolRunner, ToolRunError } from "./tools.js";
import type { VideoGenerator } from "./video-generation.js";
import { ProviderVideos } from "./provider-videos.js";
import { AudioGenerationError, ProviderAudio, type AudioGenerator } from "./audio-generation.js";
import { DoubaoVoiceSettingsStore } from "./doubao-voice-settings.js";
import { ElevenLabsSettingsStore } from "./elevenlabs-settings.js";
import { DoubaoSpeechProvider } from "./doubao-speech-provider.js";
import { ElevenLabsAudioProvider, ELEVENLABS_PROVIDER_NAME } from "./elevenlabs-audio-provider.js";
import { AUDIO_KINDS, AUDIO_PROMPT_MAX_LENGTH, DOUBAO_SPEECH_PROVIDER_ID, DOUBAO_SPEECH_PROVIDER_NAME, type AudioGenerationRequest, type AudioKind } from "../shared/audio.js";
import { SEEDANCE_PROVIDER_IDS, SEEDANCE_PROVIDERS } from "./seedance-models.js";
import { SeedanceSettingsStore } from "./seedance-settings.js";
import { MINIMAX_PROVIDER_IDS, MINIMAX_PROVIDERS } from "./minimax-models.js";
import { MinimaxSettingsStore } from "./minimax-settings.js";
import { PreinstalledPluginManager } from "./preinstalled-plugins.js";
import { keepRetiredPluginOff, PreinstalledSkillManager } from "./preinstalled-skills.js";
import { PluginSkillContentError, pluginSkillFolders, readPluginSkillContent, resolvePluginSkillFile } from "./plugin-runtime.js";
import { BUNDLED_PLUGINS_OFF, PluginCommandInputError, PluginServices, PluginToolSchemaError, entryCommands, entryPanels, type DraftRunTarget, type ProjectPanel } from "./plugin-services.js";
import { PluginHooks } from "./plugin-hooks.js";
import { PluginToolApprovals } from "./plugin-tool-approvals.js";
import { pluginToolApprovalRequest } from "./tool-hooks.js";
import { HOOK_CHANGES_MAX } from "../shared/plugin-hooks.js";
import { ProjectFileWatches } from "./project-file-watch.js";
import { projectHistory, projectUsage } from "./plugin-data.js";
import { localizePluginString, pluginAdds, pluginAppOnly, type PluginIndexEntry, type PluginLocale } from "./plugin-index.js";
import { panelStateIssue } from "../shared/plugin-panel-state.js";
import { isPluginId, networkCovers, PLUGIN_MEDIA_KINDS, PROJECT_PUBLISHER, pluginApiIssue, type PluginMediaKind, type PluginSave3DModel } from "../shared/plugin-manifest.js";
import { PageToolError, PluginPageTools, type PageToolAnswer } from "./plugin-page-tools.js";
import { PanelScreenshots, type PanelScreenshotAnswer } from "./panel-screenshots.js";
import { createPluginFolder, deletePluginFile, listPluginFiles, movePluginFile, openPluginFile, PLUGIN_FILE_MAX_BYTES, PluginFileError, writablePath, writePluginFile } from "./plugin-files.js";
import { isOwned, ownedFolders, PluginPendingWrites, ProjectIdle } from "./plugin-pending-writes.js";
import { PluginModelError, PluginModels } from "./plugin-models.js";
import { PluginGeneration, PluginGenerationError } from "./plugin-generation.js";
import { PLUGIN_GENERATION_LIMITS, readPluginGenerationRequest } from "../shared/plugin-generation.js";
import { PluginAssistant, PluginAssistantError, type PluginAssistantTool } from "./plugin-assistant.js";
import { readPluginAssistantRequest } from "../shared/plugin-assistant.js";
import { PLUGIN_MODEL_LIMITS, readPluginModelRequest } from "../shared/plugin-models.js";
import { PluginChangeError, PluginWrites } from "./plugin-writes.js";
import { PluginConfigurationError } from "./plugin-values.js";
import { downloadRelease, installRelease, PluginReleaseError, type PluginReleaseKeys } from "./plugin-releases.js";
import { PluginMarket, type PluginMarketOptions } from "./plugin-market.js";
import { PluginMarketSettingsError, PluginMarketSettingsStore } from "./plugin-market-settings.js";
import { PluginMediaModelChoiceError, PluginMediaModelChoices } from "./plugin-media-models.js";
import { PluginDevelopment } from "./plugin-development.js";
import { exportPlugin, PluginExportError } from "./plugin-export.js";
import { GitHubAccount, GitHubError } from "./plugin-github.js";
import { DeclinedUnreadableError, PluginSourceError, PluginSources, type PluginSourceNetwork } from "./plugin-sources.js";
import { capabilityGrants, missingGrants, projectFolderKey, projectPluginSuits, readProjectFile, type ProjectKind } from "./project-plugins.js";
import { startPluginUiServer, type PluginUiServer } from "./plugin-ui-server.js";
import { PluginPageStorage, PluginPageStorageError } from "./plugin-page-storage.js";
import { PluginPageFetchError, pluginPageFetch, recordProjectPluginError } from "./plugin-pages.js";
import { DRAFT_PLUGIN_PUBLISHER, draftPlugin, draftSetupId, type PluginDraftRun } from "../shared/plugin-setup.js";
import { PLUGIN_UI_HISTORY_MAX, PLUGIN_UI_LIBRARY_PROMPT_MAX, PLUGIN_UI_MESSAGE_MAX_BYTES, PLUGIN_UI_STORAGE_MAX_BYTES } from "../shared/plugin-ui-protocol.js";
import { OpenEditorError } from "./native-engine-sessions.js";
import { ExtensionHostError } from "./extension-hosts.js";
import { adoptTypedProject, availableProjectTypes, buildWebPreview, createTypedProject, projectGameHooks, projectGameUse, projectKind, projectKindAt, recognizeProjectTypes } from "./project-types.js";
import { PluginGameRuntime } from "./plugin-game-runtime.js";
import { PluginGameBridge } from "./plugin-game-bridge.js";
import { ConnectionService } from "./connections.js";
import { PluginConfigurationStore } from "./plugin-configuration.js";
import { PluginMcpHost } from "./plugin-mcp-host.js";
import { registerConnectionRoutes } from "./connection-routes.js";
import { SkillLibrary } from "./skill-library.js";
import { registerSkillRoutes } from "./skill-routes.js";
import type { PluginMention } from "../shared/contracts.js";
import { hasPluginMentionToken, PLUGIN_ARCHIVE_MAX_BYTES, PLUGIN_DOWNLOAD_SOURCES, pluginMentionToken, type PluginAddSource, type PluginDownloadSource, type PluginLogView, type PluginMcpResult, type PluginSourceUpdate, type PluginTheme, type PluginUninstallPreview, type ProjectPluginItem, type ProjectPluginsView, type StorePlugin } from "../shared/plugins.js";
import { manifestAdds, pluginRoles } from "../shared/plugin-roles.js";
import { pluginSettingsView } from "../shared/plugin-settings.js";
import { CORE_PROJECT_TYPES, projectTypePlugin } from "../shared/project-file.js";
import { getWorkspaceMedia, listWorkspaceFiles, workspaceMediaInfo, locateWorkspaceEntry, readWorkspaceFile, validateWorkspaceFile, WorkspaceError } from "./workspace.js";
import type { WorkspaceFile } from "../shared/contracts.js";
import { listWorkspaceGitChanges, readWorkspaceGitFile } from "./workspace-git.js";
import { exportProjectArchive, importProjectArchive, ProjectArchiveError } from "./project-archive.js";
import { MAX_PROJECT_COVER_BYTES, MAX_PROJECT_LOGO_BYTES } from "./project-covers.js";
import { PROJECT_ICONS, PROJECT_TONES } from "../shared/project-appearance.js";
import { PROJECT_ARCHIVE_CONTENT_TYPE, PROJECT_ARCHIVE_MAX_BYTES } from "../shared/project-archive.js";
import { AgentAttachmentError, AgentAttachmentStore, MAX_AGENT_ATTACHMENT_BYTES, MAX_AGENT_ATTACHMENTS_PER_TURN } from "./agent-attachments.js";
import { WEB_GAME_USE_CAPABILITIES, type GameRuntimeAdapter, type GameUseOpenTarget } from "../shared/playtest.js";
import { EXTERNAL_MCP_PATH, EXTERNAL_MCP_ROOTS_HEADER, type ExternalAgentSettings, type ExternalMcpLauncher, type UpdateExternalAgentSettings } from "../shared/external-mcp.js";
import type { UpdateWebSearchSettings } from "../shared/web-search.js";
import { WebSearchSettingsStore } from "./web-search-settings.js";
import { WebSearchService } from "./web-search.js";

export interface AppOptions {
  cloudApiUrl?: string;
  cloudFetch?: typeof fetch;
  dataDirectory?: string;
  /** Validated committed MiniMax settings migration, supplied by the startup owner. */
  minimaxSettingsMigrated?: boolean;
  /** Validated committed Seedance settings migration, supplied by the startup owner. */
  seedanceSettingsMigrated?: boolean;
  /** Startup verified the committed ElevenLabs settings transaction. */
  elevenlabsSettingsMigrated?: boolean;
  /** Startup verified the committed Doubao settings transaction. */
  doubaoSettingsMigrated?: boolean;
  /** Committed 3D ownership shared by catalogs, saved references and task recovery. */
  model3DMigrations?: readonly CommittedModel3DMigration[];
  piAgentDirectory?: string;
  logger?: boolean;
  /** Where the desktop app writes the logs a diagnostics export includes. */
  logDirectory?: string;
  accessToken?: string;
  allowedOrigins?: string[];
  /** Pages that may frame plugin pages, as CSP sources; the allowed origins when unset. */
  pluginFrameAncestors?: string[];
  publishApiUrl?: string;
  publishFetch?: typeof fetch;
  /** Enabled by the development entry point only when product auth is unconfigured. */
  localDebug?: boolean;
  createSession?: SessionFactory;
  generateProjectName?: ProjectNameGenerator;
  imageGenerator?: ImageGenerator;
  imageFetch?: typeof fetch;
  model3DGenerator?: Model3DGenerator;
  model3DFetch?: typeof fetch;
  /** How long Meshy, Tripo and Hyper3D wait between looks at a generation, in tests. */
  model3DPollIntervalMs?: number;
  videoGenerator?: VideoGenerator;
  videoFetch?: typeof fetch;
  audioGenerator?: AudioGenerator;
  audioFetch?: typeof fetch;
  modelDiscoveryFetch?: typeof fetch;
  createModelRuntime?: () => Promise<ModelRuntime>;
  bundledPluginsDirectory?: string;
  /** The `@ohmygame/plugin-ui` package that plugin pages load their styles and bridge from. */
  pluginUiDirectory?: string;
  /** The plugin pages' port, which the desktop app picks so it can keep their frames in. */
  pluginUiPort?: number;
  /** Keys whose signatures make a release installable, and the publishers each signs for. */
  pluginReleaseKeys?: PluginReleaseKeys;
  /** The market's `index.json`; without one Browse lists only what's installed. */
  pluginIndexUrl?: string;
  /** The Skills market's `index.json`; none turns it off. */
  skillIndexUrl?: string;
  /** Replaces the market's release keys, for tests. */
  pluginMarketKeys?: PluginMarketOptions["keys"];
  /** Replaces the network for adding plugins from the market and GitHub, in tests. */
  pluginSourceNetwork?: PluginSourceNetwork;
  /** How long a plugin in development waits for its edits to settle, in tests. */
  pluginDevelopmentSettleMs?: number;
  preinstalledPluginsDirectory?: string;
  /** Safe mode: every plugin is off, its own choices kept for when the app starts normally. */
  pluginSafeMode?: boolean;
  /** Catalog and covers bundled with the app; omitted means no examples. */
  examplesDirectory?: string;
  /** Full example folders already prepared in a development checkout. */
  preparedExamplesDirectory?: string;
  playtestDriver?: GameRuntimeAdapter;
  browserDriver?: BrowserDriver;
  webSearchFetch?: typeof fetch;
  networkSettings?: NetworkSettingsService;
  /** How Claude Code and Codex start the `ohmygame-mcp` launcher; the desktop app provides it. */
  externalMcpLauncher?: ExternalMcpLauncher;
  /** The Skill people copy to their clients by hand; defaults to the repository's. */
  externalAgentSkillDirectory?: string;
}

const createProjectSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      name: { type: "string", maxLength: PUBLISH_GAME_TITLE_MAX_LENGTH },
      type: { type: "string", enum: PROJECT_TYPE_IDS },
      exampleId: { type: "string", pattern: EXAMPLE_ID_PATTERN, maxLength: 80 },
      workspacePath: { type: "string", minLength: 1, maxLength: 4096 },
      pluginId: { type: "string", minLength: 1, maxLength: 512 },
      projectType: { type: "string", minLength: 1, maxLength: 512 },
    },
  },
} as const;

const renameProjectSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: { name: { type: "string", minLength: 1, maxLength: PUBLISH_GAME_TITLE_MAX_LENGTH } },
  },
} as const;

const projectAppearanceSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      icon: { type: "string", enum: [...PROJECT_ICONS] },
      tone: { type: "integer", minimum: 0, maximum: PROJECT_TONES - 1 },
      cover: { type: "string", enum: ["template"] },
    },
  },
} as const;

const runSettingsSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["startupDirectory", "startupScript", "previewPath", "previewViewport"],
    properties: {
      startupDirectory: { type: "string", minLength: 1, maxLength: 1_000 },
      startupScript: { type: "string", minLength: 1, maxLength: 200 },
      packageManager: { enum: ["npm", "pnpm", "yarn", "bun"] },
      previewPath: { type: "string", maxLength: 1_000 },
      previewViewport: { anyOf: [{ enum: PREVIEW_VIEWPORTS }, { type: "string", maxLength: 200, pattern: PLUGIN_PREVIEW_DEVICE_PATTERN }] },
      webPreviewEnabled: { type: "boolean" },
      previewAutoStart: { type: "boolean" },
      previewMode: { enum: ["auto", "script", "static", "command"] },
      previewCommand: { type: "string", maxLength: 2_000 },
      previewArguments: { type: "array", maxItems: 20, items: { type: "string", maxLength: 500 } },
      previewPort: { type: "integer", minimum: 1024, maximum: 65535 },
      previewIdleMinutes: { type: "integer", minimum: 0, maximum: 60 },
    },
  },
} as const;

const assetPathQuerySchema = {
  type: "object",
  additionalProperties: false,
  required: ["path"],
  properties: { path: { type: "string", minLength: 1, maxLength: 1_000 } },
} as const;

const renameAssetSchema = {
  querystring: assetPathQuerySchema,
  body: ASSET_NAME_BODY_SCHEMA,
} as const;

const nullableSecretSchema = { anyOf: [{ type: "string", maxLength: 10_000 }, { type: "null" }] } as const;
/** The kinds of project whose instructions Settings shows, in the order it shows them. */
const BUILT_IN_INSTRUCTION_TYPES = ["web-game", "general", "asset-canvas", "plugin"] as const;

const agentInstructionsSchema = {
  body: {
    type: "object", additionalProperties: false, required: ["custom"],
    // The store trims and checks the length; the schema only keeps a request's size in bounds.
    properties: { custom: { type: "string", maxLength: USER_INSTRUCTIONS_MAX_CHARACTERS * 2 } },
  },
} as const;

const webSearchSettingsSchema = {
  body: {
    type: "object", additionalProperties: false, required: ["enabled", "provider", "fallback"],
    properties: {
      enabled: { type: "boolean" }, provider: { enum: ["auto", "exa", "parallel", "custom"] }, fallback: { type: "boolean" },
      exaApiKey: nullableSecretSchema, parallelApiKey: nullableSecretSchema,
      custom: {
        type: "object", additionalProperties: false, required: ["name", "endpoint", "toolName"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 100 }, endpoint: { type: "string", minLength: 1, maxLength: 2_000 },
          toolName: { type: "string", minLength: 1, maxLength: 200 }, apiKey: nullableSecretSchema,
        },
      },
    },
  },
} as const;
const publishProjectSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["accessToken", "title"],
    properties: {
      accessToken: { type: "string", minLength: 1, maxLength: 10_000 },
      title: { type: "string", minLength: 1, maxLength: 200 },
      description: { type: "string", maxLength: 2_000 },
      multiplayer: MULTIPLAYER_MANIFEST_SCHEMA,
    },
  },
} as const;

const promptSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["prompt"],
    properties: {
      prompt: { type: "string" },
      mode: { enum: ["normal", "planning"] },
      mentions: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "displayName", "marketplaceId"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 200 },
            displayName: { type: "string", minLength: 1, maxLength: 200 },
            marketplaceId: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
      references: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["type", "path"],
          properties: {
            type: { const: "workspace-file" },
            path: { type: "string", minLength: 1, maxLength: 1_000 },
          },
        },
      },
      contexts: {
        type: "array",
        maxItems: 12,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["kind", "label", "text"],
          properties: {
            kind: { enum: ["design-document", "canvas-board", "preview-element", "plugin-panel", "skill-request"] },
            label: { type: "string", minLength: 1, maxLength: 200 },
            text: { type: "string", minLength: 1, maxLength: 16_000 },
          },
        },
      },
      images: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["mediaType", "data"],
          properties: {
            mediaType: { enum: ["image/png", "image/jpeg", "image/webp", "image/gif"] },
            data: { type: "string", minLength: 1 },
            name: { type: "string", minLength: 1, maxLength: 255 },
          },
        },
      },
      attachments: {
        type: "array",
        maxItems: MAX_AGENT_ATTACHMENTS_PER_TURN,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "batchId"],
          properties: {
            id: { type: "string", pattern: "^[a-fA-F0-9-]{36}$" },
            batchId: { type: "string", pattern: "^[a-fA-F0-9-]{36}$" },
          },
        },
      },
    },
  },
} as const;

const reviseLastPromptSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["prompt"],
    properties: { prompt: { type: "string", minLength: 1 }, mode: { enum: ["normal", "planning"] } },
  },
} as const;

const AGENT_RUNTIME_BRIDGE_PATH = "/agent-runtime-bridge/mcp";

/** Lists game_use for external agents when the daemon runs without the desktop app. */
const UNAVAILABLE_GAME_RUNTIME: GameRuntimeAdapter = {
  available: false,
  capabilities: { ...WEB_GAME_USE_CAPABILITIES, projectTypes: [] },
  request: async () => { throw new Error("Game use is not available in this environment"); },
  close: () => {},
};

const externalAgentSettingsSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["enabled"],
    properties: { enabled: { type: "boolean" } },
  },
} as const;

const answerApprovalSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["decision"],
    properties: { decision: { enum: ["allow", "allow-always", "deny"] } },
  },
} as const;

const answerQuestionnaireSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["requestId"],
    properties: {
      requestId: { type: "string", minLength: 1 },
      cancelled: { type: "boolean" },
      answers: {
        type: "array",
        maxItems: 4,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["questionId", "value"],
          properties: {
            questionId: { type: "string", minLength: 1, maxLength: 80 },
            values: { type: "array", minItems: 1, maxItems: 21, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 2_000 } },
            value: { type: "string", minLength: 1, maxLength: 42_100 },
          },
        },
      },
    },
  },
} as const;

const renameConversationSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["title"],
    properties: { title: { type: "string", minLength: 1, maxLength: 80 } },
  },
} as const;

const modelRefSchema = {
  type: "object",
  additionalProperties: false,
  required: ["provider", "id"],
  properties: {
    provider: { type: "string", minLength: 1, maxLength: 100 },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

const setConversationModelSchema = { body: modelRefSchema } as const;
const agentDefaultsSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["model"],
    properties: { model: modelRefSchema, reasoningLevel: { enum: AGENT_REASONING_LEVELS }, nativeReasoningLevel: { type: "string", minLength: 1, maxLength: 100 } },
  },
} as const;
const gameIdeaSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["type", "locale"],
    properties: {
      type: { enum: PROJECT_TYPE_IDS },
      locale: { type: "string", minLength: 1, maxLength: 20 },
      model: modelRefSchema,
      avoid: { type: "string", maxLength: 2_000 },
    },
  },
} as const;
const setConversationFastModeSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["enabled"],
    properties: { enabled: { type: "boolean" } },
  },
} as const;
const setConversationReasoningSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["level"],
    properties: { level: { type: "string", minLength: 1, maxLength: 100 } },
  },
} as const;

/** Why a story made before web stories cannot play, build, or publish yet. */
const CHECKPOINT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Plugins pages opened this soon after a check reuse it, so npm and GitHub aren't asked on every visit. */
const PLUGIN_UPDATE_CHECK_REUSE_MS = 5 * 60 * 1000;

/** A draft run that failed, carried out of an undoable change so the change is kept as failed. */
class DraftRunFailure extends Error {
  constructor(readonly run: PluginDraftRun) { super(run.error ?? "The draft's code failed"); }
}

export function createApp(options: AppOptions = {}) {
  const model3DMigrations = structuredClone(options.model3DMigrations ?? []);
  const retiredNative3D = model3DMigrations.map(({ references }) => references.source);
  const mediaMigrations: MediaMigrationState = {
    elevenlabs: options.elevenlabsSettingsMigrated === true,
    doubao: options.doubaoSettingsMigrated === true,
    minimax: options.minimaxSettingsMigrated === true,
    seedance: options.seedanceSettingsMigrated === true,
    model3D: model3DMigrations.map(({ references }) => references),
  };
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const dataDirectory = options.dataDirectory ?? path.join(repositoryRoot, ".data");
  const piAgentDirectory = options.piAgentDirectory ?? process.env.PI_CODING_AGENT_DIR ?? path.join(dataDirectory, "pi-agent");
  const conversationImages = new ConversationImageStore(path.join(dataDirectory, "cache", "conversation-images"));
  const events = new RuntimeEventBus(1_000, (event) => conversationImages.event(event));
  const activityStreams = new Set<(snapshot: string) => void>();
  let activityPending = false;
  const notifyProjectActivity = () => {
    if (activityPending || !activityStreams.size) return;
    activityPending = true;
    setImmediate(() => {
      activityPending = false;
      if (!activityStreams.size) return;
      const snapshot = JSON.stringify(projectActivity());
      for (const send of activityStreams) send(snapshot);
    });
  };
  const projects = new ProjectManager(dataDirectory, notifyProjectActivity, mediaMigrations);
  const notices = new AgentNoticeLog((projectId) => projects.get(projectId)?.name ?? null);
  events.subscribeAll((event) => notices.event(event));
  const attachments = new AgentAttachmentStore();
  const conversations = new ConversationManager(conversationImages, (runtime, id) => agentRuntimes.settings.resolveProfileId(runtime, id));
  const agentPlaytests = new Map<string, OwnedPlaytestDriver>();
  const publishing = new Set<string>();
  // Projects whose web build is being exported; a build and a publish share the build output.
  const building = new Set<string>();
  const artifacts = new ArtifactBuilder({
    dataDirectory,
    account: publishedGameAccount(process.env.OHMYGAME_ACCOUNT_ISSUER ?? options.publishApiUrl ?? process.env.CLOUD_API_URL ?? process.env.PUBLISH_API_URL),
    gameServiceUrl: publishedGameService(gameServiceUrlFor(process.env, options.publishApiUrl ?? process.env.CLOUD_API_URL ?? process.env.PUBLISH_API_URL)),
  });
  const localMultiplayer = new LocalMultiplayerRuntime();
  /**
   * The local service and its registrations end with OhMyGame, so a game set
   * up earlier gets its deployment back before it plays or publishes. Best
   * effort: the game's own connection and the publish check report what is left.
   */
  /** A game's own multiplayer rules, server/rules.ts in its startup directory. */
  const gameRulesFile = async (project: ProjectState) => {
    const [{ findGameRules }, { absolutePath }] = await Promise.all([
      import("@ohmygame/server"),
      resolveStartupDirectory(project.workspacePath, project.startupDirectory ?? "."),
    ]);
    return findGameRules(absolutePath);
  };
  const restoreLocalMultiplayer = async (project: ProjectState) => {
    if (project.type !== "web-game" && project.type !== "general") return;
    try {
      const config = await readWorkspaceMultiplayer(project);
      const restored = config && await localMultiplayer.restore(project.id, config, await gameRulesFile(project));
      if (config && restored && restored.serverUrl !== config.serverUrl) await moveWorkspaceMultiplayer(project, config, restored);
    } catch {}
    // Local sign-in, saves and leaderboards follow the local service to its current address.
    try {
      await moveLocalGameServices(project, () => localMultiplayer.gameServices(project.id));
    } catch {}
  };
  const examples = new ExampleStore(options.examplesDirectory, dataDirectory, options.preparedExamplesDirectory);
  const localPublisher = options.localDebug ? new LocalPublisher() : undefined;
  const cloudModels = new CloudModelsClient(options.cloudApiUrl ?? options.publishApiUrl ?? process.env.CLOUD_API_URL ?? process.env.PUBLISH_API_URL ?? "http://127.0.0.1:43130", options.cloudFetch);
  let cloudUserId: string | undefined;
  const publisher = localPublisher ?? new RemotePublisher({
    apiUrl: options.publishApiUrl ?? process.env.CLOUD_API_URL ?? process.env.PUBLISH_API_URL ?? "http://127.0.0.1:43130",
    fetch: options.publishFetch,
  });
  // Likes need an account since 2026-12, so the anonymous visitor kept here is unused.
  // Remove this cleanup in 2027-06, once releases that saved it have updated.
  void rm(path.join(dataDirectory, "community-visitor.json"), { force: true }).catch(() => undefined);
  // The plugin services are made below; a build only runs once the app is up.
  const gameTuning = new GameTuning({
    push: (project, values) => previews.setTuning(project, values),
    publish: (project, state) => events.publish(project.id, "preview.tuning", state),
  });
  const previews = new PreviewManager(events, {
    tuning: gameTuning,
    webBuild: (project, signal, log) => buildWebPreview({ folder: project.workspacePath, services: pluginServices, signal, onProgress: log }),
  });
  const checkpoints = new CheckpointStore();
  const projectWrites = new ProjectWrites();
  const webSearchSettings = new WebSearchSettingsStore(dataDirectory);
  const browserSettings = new BrowserSettingsStore(dataDirectory);
  const projectBrowsers = new ProjectBrowserStore();
  const questionnaireSettings = new QuestionnaireSettingsStore(dataDirectory);
  const fileHistorySettings = new FileHistorySettingsStore(dataDirectory);
  const agentInstructions = new AgentInstructionsStore(dataDirectory);
  const onboarding = new OnboardingStore(dataDirectory);
  const networkSettings = options.networkSettings ?? new NetworkSettingsService(dataDirectory);
  const meshySettings = new MediaProviderKeyStore(dataDirectory, "meshy", "Meshy");
  const tripoSettings = new MediaProviderKeyStore(dataDirectory, "tripo", "Tripo");
  const hyper3dSettings = new MediaProviderKeyStore(dataDirectory, "hyper3d", "Hyper3D");
  const native3DProviders = [["meshy", "Meshy", meshySettings], ["tripo", "Tripo", tripoSettings], ["hyper3d", "Hyper3D", hyper3dSettings]] as const;
  const settingsWrites = new SettingsWrites();
  const seedanceSettings = new SeedanceSettingsStore(dataDirectory, settingsWrites);
  const minimaxSettings = new MinimaxSettingsStore(dataDirectory, settingsWrites);
  const doubaoVoiceSettings = new DoubaoVoiceSettingsStore(dataDirectory);
  const elevenLabsSettings = new ElevenLabsSettingsStore(dataDirectory);
  const providerModelSettings = new ProviderModelSettingsStore(dataDirectory, piAgentDirectory, settingsWrites);
  // Coding agents reach OhMyGame's tools over loopback only when they cannot take them over their own pipe.
  const agentRuntimes = new AgentRuntimeService(dataDirectory, () => {
    const address = app.server.address();
    return address && typeof address === "object" ? `http://127.0.0.1:${address.port}` : undefined;
  });
  /** Whether a model's provider is on: a Pi provider in Providers, or a coding agent turned on there. */
  const modelProviderEnabled = (provider: string) => isAgentRuntimeId(provider) ? agentRuntimes.has(provider) && agentRuntimes.settings.get(provider).enabled : providerEnabled(provider);
  const webSearch = new WebSearchService(webSearchSettings, options.webSearchFetch);
  const openAIEndpoint = new ModelEndpointSettingsStore(
    dataDirectory,
    "openai-endpoint.json",
    "https://api.openai.com/v1",
    "OpenAI",
  );
  // The custom Base URL is for OpenAI API keys only. A ChatGPT sign-in token must go to OpenAI
  // itself, never through a proxy, so the override is dropped while that credential is stored.
  let openAIEndpointRegistered = false;
  const syncOpenAIEndpoint = async (runtime: ModelRuntime) => {
    const baseUrl = openAIEndpoint.override();
    const signedIn = baseUrl
      ? (await runtime.listCredentials()).some((credential) => credential.providerId === "openai" && credential.type === "oauth")
      : false;
    if (baseUrl && !signedIn) {
      runtime.registerProvider("openai", { baseUrl });
      openAIEndpointRegistered = true;
    } else if (openAIEndpointRegistered) {
      runtime.unregisterProvider("openai");
      openAIEndpointRegistered = false;
    }
  };
  const catalogRefresh = new ModelCatalogRefresh((id) => providerEnabled(id) && !providerModelSettings.isCustom(id));
  let modelRuntimePromise: Promise<ModelRuntime> | undefined;
  const getModelRuntime = () => modelRuntimePromise ??= (async () => {
    const runtime = await (options.createModelRuntime ?? (() => ModelRuntime.create({
      authPath: path.join(piAgentDirectory, "auth.json"),
      modelsPath: path.join(piAgentDirectory, "models.json"),
    })))();
    await syncOpenAIEndpoint(runtime);
    catalogRefresh.schedule(runtime);
    return runtime;
  })();
  const resolveModels = (runtime: ModelRuntime, models: RuntimeModel[]) => {
    if (!models.some((model) => model.reasoning && providerModelSettings.isCustom(model.provider))) return models;
    const catalog = customModelCatalog(runtime.getModels());
    return models.map((model) => providerModelSettings.resolveModel(model, catalog));
  };
  const resolveModel = (runtime: ModelRuntime, model: RuntimeModel | undefined) => model ? resolveModels(runtime, [model])[0] : undefined;
  const availableModel = async (provider: string, id: string) => {
    if (!providerEnabled(provider)) return undefined;
    const runtime = await getModelRuntime();
    return resolveModel(runtime, (await runtime.getAvailable(provider)).find((model) => model.id === id));
  };
  // What canvas text, project names, game ideas and plugins answer with: Pi's
  // models and the coding agents' that can run sealed.
  const textModels = new TextModels({
    runtime: getModelRuntime,
    piModels: async (runtime) => resolveModels(runtime, (await runtime.getAvailable()).filter((model) => providerEnabled(model.provider)))
      .filter((model) => providerModelSettings.isVisible(model)),
    piDefault: () => configuredDefaultModel(dataDirectory, piAgentDirectory),
    // Either field set by the project makes the default its own; the other may come from the app's.
    projectDefault: (workspacePath) => {
      const own = SettingsManager.create(workspacePath, piAgentDirectory).getProjectSettings();
      return own.defaultProvider || own.defaultModel ? configuredDefaultModel(workspacePath, piAgentDirectory) : undefined;
    },
    agents: {
      models: () => agentRuntimes.models(),
      model: (ref) => agentRuntimes.model(ref.provider as AgentRuntimeId, ref.id),
      run: (request) => agentRuntimes.run(request),
      defaultModel: () => agentRuntimes.settings.defaultModel(),
    },
  });
  const publishConversationRenamed = (conversation: StoredConversation["summary"]) => {
    events.publish(
      conversation.projectId,
      "conversation.renamed",
      { conversation },
      { conversationId: conversation.id },
    );
  };
  const publishProjectRenamed = (project: ProjectState) => {
    events.publish(project.id, "project.renamed", { project: { ...project } });
  };
  const projectNaming = new ProjectNaming(projects, options.generateProjectName ?? (async (prompt, model, signal) => {
    // The conversation's model when it can answer outside it, else the default.
    const selected = (model && await textModels.choose(model)) || await textModels.choose(undefined);
    if (!selected || signal.aborted) return undefined;
    return generateProjectName(textModels, selected, prompt, signal);
  }), publishProjectRenamed);
  const openAIImages = new OpenAIImageSettingsStore(dataDirectory);
  const imageConnection = openAIImageConnection(openAIImages, getModelRuntime);
  const modelAuth = new ModelAuthManager(getModelRuntime, {
    // Same ID Pi's own CLI uses, persisted in the agent directory's global settings.
    getDeviceId: () => SettingsManager.create(piAgentDirectory, piAgentDirectory).getOrCreateDeviceId(),
    onCredentialsChanged: async (runtime, providerId) => {
      await syncOpenAIEndpoint(runtime);
      catalogRefresh.invalidate(providerId);
      void catalogRefresh.refresh(runtime, providerId, true).catch(() => {});
    },
  });
  // compat: since beta.5.12, remove from beta.7 and 2026-12-31 with the built-in vendor connections.
  // Whether the person still uses a vendor through its built-in connection, by
  // the official plugin that now provides it (`src/shared/vendor-plugins.ts`).
  const vendorConnections: Readonly<Record<string, () => boolean>> = {
    "ohmygame/meshy": () => !retiredNative3D.includes("meshy") && meshySettings.get().configured,
    "ohmygame/tripo": () => !retiredNative3D.includes("tripo") && tripoSettings.get().configured,
    "ohmygame/minimax": () => !mediaMigrations.minimax && MINIMAX_PROVIDER_IDS.some((id) => minimaxSettings.get(id).configured),
    "ohmygame/seedance": () => !mediaMigrations.seedance && SEEDANCE_PROVIDER_IDS.some((id) => seedanceSettings.get(id).configured),
    "ohmygame/doubao-voice": () => !mediaMigrations.doubao && doubaoVoiceSettings.get().configured,
    "ohmygame/elevenlabs": () => !mediaMigrations.elevenlabs && Boolean(elevenLabsSettings.key()),
  };
  // While the built-in connection is in use, the vendor's plugin provider, turned
  // on for the move, stays out of sight until a launch moves the key to it.
  const waitingVendorProvider = (id: string): boolean => {
    const inUse = vendorConnections[providerPlugin(id) ?? ""];
    return Boolean(inUse?.() && !pluginModelProviders.list().some((item) => item.id === id && item.configured));
  };
  const providerEnabled = (id: string) => {
    if (waitingVendorProvider(id)) return false;
    if (mediaMigrations.elevenlabs && id === "elevenlabs") return false;
    if (mediaMigrations.doubao && (id === DOUBAO_SPEECH_PROVIDER_ID || id === "volcengine-seed-audio")) return false;
    if (retiredNative3D.some((source) => source === id)) return false;
    if (!retiredNative3D.includes("hyper3d") && (id === "hyper3d" || id === "cloud-hyper3d"))
      return providerModelSettings.isEnabled("hyper3d") && providerModelSettings.isEnabled("cloud-hyper3d");
    return providerModelSettings.isEnabled(id);
  };
  const codexImages = new CodexImageProvider(path.join(dataDirectory, "agent-runtimes"), (recheck) => agentRuntimes.codexImageConnection(recheck));
  const providerImages = new ProviderImages(getModelRuntime, options.imageFetch, () => seedanceSettings.key("volcengine-ark"), providerEnabled, {
    seedanceSettingsMigrated: options.seedanceSettingsMigrated,
    codexImages,
    openAIConnection: () => imageConnection.resolve(),
    customProviders: () => providerModelSettings.customProviderCatalog(),
    migrateLegacyModels: (id, models) => providerModelSettings.migrateLegacyImageModels(id, models, async () => { await (await getModelRuntime()).refresh({ allowNetwork: false, providers: [id] }); }),
    defaultModel: () => providerModelSettings.defaultImageModel(),
    // Made with the plugin services below, before any request comes.
    pluginImages: {
      imageProviders: (locale) => pluginMediaProviders.imageProviders(locale),
      generateImage: (model, input, signal, recovery) => pluginMediaProviders.generateImage(model, input, signal, recovery),
      backgroundRemovalModels: () => pluginMediaProviders.backgroundRemovalModels(),
      removeBackground: (model, bytes, signal, journal) => pluginMediaProviders.removeBackground(model, bytes, signal, journal),
      waitingForKey: (kind) => pluginMediaProviders.waitingForKey(kind),
    },
  });
  const providerVideos = new ProviderVideos(getModelRuntime, options.videoFetch, (providerId) => seedanceSettings.key(providerId), providerEnabled, {
    customProviders: () => providerModelSettings.customProviderCatalog(), defaultModel: () => providerModelSettings.defaultVideoModel(),
    minimaxSettingsMigrated: options.minimaxSettingsMigrated,
    seedanceSettingsMigrated: options.seedanceSettingsMigrated,
    minimaxApiKey: (providerId) => minimaxSettings.key(providerId),
    // Made with the plugin services below, before any request comes.
    pluginVideos: {
      videoProviders: () => pluginMediaProviders.videoProviders(),
      generateVideo: (model, input, signal, journal) => pluginMediaProviders.generateVideo(model, input, signal, journal),
      waitingForKey: (kind) => pluginMediaProviders.waitingForKey(kind),
    },
  });
  const providerModels3D = new ProviderModels3D({
    runtime: getModelRuntime,
    meshy: { generator: new MeshyProvider(() => meshySettings.key(), options.model3DFetch, options.model3DPollIntervalMs, () => providerEnabled("meshy")), configured: () => meshySettings.get().configured },
    tripo: { generator: new TripoProvider(() => tripoSettings.key(), options.model3DFetch, options.model3DPollIntervalMs, () => providerEnabled("tripo")), configured: () => tripoSettings.get().configured },
    hyper3d: { generator: new Hyper3DProvider(() => hyper3dSettings.key(), options.model3DFetch, options.model3DPollIntervalMs, () => providerEnabled("hyper3d")), configured: () => hyper3dSettings.get().configured },
    customProviders: () => providerModelSettings.customProviderCatalog(),
    nativeModels: (id) => providerModelSettings.models3D(id), isVisible: (model) => providerModelSettings.isVisible(model),
    isEnabled: providerEnabled, request: options.model3DFetch, pollIntervalMs: options.model3DPollIntervalMs, defaultModel: () => providerModelSettings.defaultModel3D(), cloud: cloudModels,
    plugins: { waitingForKey: (kind) => pluginMediaProviders.waitingForKey(kind), balance3D: (provider, signal) => pluginMediaProviders.balance3D(provider, signal), model3DProviders: () => pluginMediaProviders.model3DProviders(), animationActions: (model, options, signal) => pluginMediaProviders.animationActions(model, options, signal), animate3D: (model, input, signal) => pluginMediaProviders.animate3D(model, input, signal), generate3D: (model, input, signal, journal) => pluginMediaProviders.generate3D(model, input, signal, journal) },
  });
  const doubaoSpeechProvider = new DoubaoSpeechProvider({
    key: (service) => doubaoVoiceSettings.key(service),
    defaultVoiceId: () => doubaoVoiceSettings.defaultVoiceId(),
    enabled: () => providerEnabled(DOUBAO_SPEECH_PROVIDER_ID),
    request: options.audioFetch,
  });
  const elevenLabsProvider = new ElevenLabsAudioProvider(
    () => elevenLabsSettings.key(), options.audioFetch, () => providerEnabled("elevenlabs"),
  );
  const providerAudio = new ProviderAudio(async () => [...(mediaMigrations.doubao ? [] : [doubaoSpeechProvider]), ...(mediaMigrations.elevenlabs ? [] : [elevenLabsProvider]), ...await pluginMediaProviders.audioAdapters(providerEnabled)], () => Object.fromEntries(AUDIO_KINDS.flatMap((kind) => {
    const model = providerModelSettings.defaultMediaModel(kind);
    return model ? [[kind, model]] : [];
  })));
  const mediaRequests = new MediaRequests({
    image: options.imageGenerator ? undefined : (signal) => providerImages.catalog(signal),
    video: options.videoGenerator ? undefined : (signal) => providerVideos.catalog(signal),
  }, (media) => providerModelSettings.defaultMediaModel(media));
  const mediaModelsFor = (projectId: string) => new AgentMediaModels(
    mediaRequests,
    options.audioGenerator ? undefined : () => providerAudio.catalog(),
    () => projects.get(projectId)?.mediaModelDefaults,
    options.model3DGenerator ? undefined : {
      models: async (operation) => (operation === "image" || operation === "text" ? (await providerModels3D.catalog()).models : await providerModels3D.operationModels())
        .filter((model) => (model.operations ?? ["image"]).includes(operation)),
      // With no 3D model connected, there is none to report.
      resolve: (operation, model) => tools.model3D(operation, model, projectId).catch((cause) => {
        if (cause instanceof ToolRunError && cause.statusCode === 503) return {};
        throw cause;
      }),
      actions: (model, rig) => tools.animationActions(model, rig),
    },
    (usage) => isMediaGenerationOff(usage, projects.get(projectId), providerModelSettings.mediaGenerationOff()),
    (model, kind) => migratedAudioSelection(model, kind, mediaMigrations),
  );
  const tools = new ToolRunner(
    dataDirectory,
    options.imageGenerator ?? providerImages,
    options.model3DGenerator ?? providerModels3D,
    options.videoGenerator ?? providerVideos,
    projectToolMedia(projects),
    async (toolId, input, projectId) => {
      if (toolId === "animate-3d" || toolId === "remove-image-background") return input;
      const project = projectId ? projects.get(projectId) : undefined;
      if (projectId && !project) throw new ToolRunError("Project not found", 404);
      if (toolId === "generate-audio") {
        const { model: explicit, kind } = input as AudioGenerationRequest;
        const selected = await providerAudio.resolveModel(explicit, kind, project?.mediaModelDefaults);
        if (!selected) {
          if (options.audioGenerator) return input;
          throw new ToolRunError(`No ${kind ? `${kind.replace("-", " ")} ` : ""}audio model is available. Connect an audio provider first.`, 503);
        }
        return { ...input, model: { provider: selected.provider, id: selected.id } };
      }
      if (toolId === "generate-image" || toolId === "generate-video") {
        const usage = toolId === "generate-image" ? "image" : "video";
        const resolved = usage === "image"
          ? await mediaRequests.image(input as RunImageToolRequest, project?.mediaModelDefaults?.image)
          : await mediaRequests.video(input as RunVideoToolRequest, project?.mediaModelDefaults?.video);
        if (resolved) return resolved;
        if (usage === "image" ? options.imageGenerator : options.videoGenerator) return input;
        throw new ToolRunError(`No ${usage} model is available. Connect a provider and choose a default model in Providers or Project settings.`, 503);
      }
      const explicit = (input as { model?: AgentModelRef }).model;
      let selected = preferredModel(explicit, project?.mediaModelDefaults?.["3d"], providerModelSettings.defaultMediaModel("3d"));
      if (!selected) {
        if (options.model3DGenerator) return input;
        const processing3D = "operation" in input && (input.operation === "retexture" || input.operation === "remesh");
        const catalog = processing3D ? { models: (await providerModels3D.operationModels()).filter((model) => model.operations?.includes(input.operation!)) } : await providerModels3D.catalog();
        const first = catalog.models[0];
        if (first) selected = { provider: first.provider, id: first.id };
      }
      if (!selected) throw new ToolRunError("No 3D model is available. Connect a provider and choose a default model in Providers or Project settings.", 503);
      return { ...input, model: { ...selected } };
    },
    options.audioGenerator ?? providerAudio,
    mediaMigrations,
    new NativeModel3DRecovery(dataDirectory, model3DMigrations, async ({ references }, url) => {
      const unavailable = () => new Model3DGenerationError("Enable the reviewed 3D plugin and configure its original API key to resume this task", 409);
      if (!providerEnabled(references.target) || (await checkModel3DMigrationPackage(dataDirectory, references.source)).issue) throw unavailable();
      const provider = (await pluginMediaProviders.providers()).find((item) => item.id === references.target);
      if (url && !networkCovers(provider?.entry.manifest.capabilities?.network, url))
        throw new Model3DGenerationError("The native 3D recovery address is not on an approved plugin host", 409);
      const key = provider?.provider.apiKey && pluginServices.values.secret(provider.entry, provider.provider.apiKey);
      if (!key) throw unavailable();
      return key;
    }, options.model3DFetch),
  );
  /** Plugins: their index, the person's decisions, and the hosts that run native code. */
  // Explicit legacy bundles are retained for migration fixtures and custom hosts.
  const bundledPlugins = options.bundledPluginsDirectory;
  // Plugins' `appliesTo` matches what a folder's project is in the app (a Web
  // game, an Asset Canvas), which its `ohmygame.json` doesn't tell apart.
  const projectFolderKeys = new Map<string, string>();
  /** The project at a folder, given as its path or its real path. */
  const projectAtFolder = async (folder: string): Promise<ProjectState | undefined> => {
    for (const project of projects.list()) {
      if (project.workspacePath === folder) return project;
      let key = projectFolderKeys.get(project.workspacePath);
      if (!key) {
        key = await realpath(project.workspacePath).catch(() => path.resolve(project.workspacePath));
        projectFolderKeys.set(project.workspacePath, key);
      }
      if (key === folder) return project;
    }
    return undefined;
  };
  /** Whether a project is at a folder, given as its path or, once `projectAtFolder` has seen it, its real path. */
  const projectIsAt = (project: ProjectState, folder: string) =>
    project.workspacePath === folder || projectFolderKeys.get(project.workspacePath) === folder;
  const projectKindAtFolder = async (folder: string): Promise<ProjectKind | undefined> => {
    const project = await projectAtFolder(folder);
    return project ? projectKindOf(project) : undefined;
  };
  const preinstalledDirectory = options.preinstalledPluginsDirectory ?? (bundledPlugins ? undefined : path.join(repositoryRoot, ".runtime", "preinstalled-plugins"));
  const preinstalledPlugins = new PreinstalledPluginManager(preinstalledDirectory, dataDirectory);
  /** Built into the same folder, under `skills/`. */
  const preinstalledSkills = new PreinstalledSkillManager(preinstalledDirectory && path.join(preinstalledDirectory, "skills"), dataDirectory);
  const pluginServices = new PluginServices({
    settingsWrites,
    directory: path.join(dataDirectory, "plugin-store"),
    bundled: bundledPlugins,
    bundledOff: BUNDLED_PLUGINS_OFF,
    bundledReplacements: () => preinstalledPlugins.bundledReplacements(),
    projectKind: projectKindAtFolder,
    // A folder that isn't one of the person's projects, such as a draft's playground, carries nothing it runs.
    projectEngaged: async (folder) => {
      const project = await projectAtFolder(folder);
      return project ? projectEngaged(project) : false;
    },
    onBundledError: (err) => app.log.warn({ err }, "Could not index the bundled plugins"),
    ...(options.pluginSafeMode ? { safeMode: true } : {}),
  });
  // Indexing the bundled plugins starts now; every use of the plugin services waits for it.
  const pluginServicesReady = pluginServices.ready().catch((err: unknown) => app.log.warn({ err }, "Could not load the plugins"));
  projects.recognizesEngine = (folder) => pluginServices.recognizesFolder(folder);

  const pluginConfiguration = new PluginConfigurationStore(dataDirectory);
  const pluginMcpHost = new PluginMcpHost();
  const connections = new ConnectionService(dataDirectory, piAgentDirectory, pluginConfiguration, pluginMcpHost);
  const github = new GitHubAccount(pluginConfiguration);
  let agents: AgentManager;
  /** Records the person's first Play or message in a project from elsewhere; true when this was it. */
  const engageProject = async (project: ProjectState): Promise<boolean> => {
    try {
      if (!(await projects.engage(project.id))) return false;
    } catch (cause) {
      app.log.warn({ err: cause }, "Could not record the first run of a project");
      return false;
    }
    events.publish(project.id, "project.updated", { project: structuredClone(project) });
    // The plugins it carries may run now.
    await pluginServices.changed(project.workspacePath).catch(() => {});
    return true;
  };
  const snapshotWorkspace = (project: ProjectState) => projectWrites.snapshot(project.id, async () => {
    if (!projects.get(project.id)) throw new Error("Project not found");
    if (await checkpoints.unfinished(project)) throw new Error("Recover the interrupted file restore before continuing.");
    // A generation still running holds nothing: it saves its output as a write, which this snapshot drains.
    // A plugin change left unrecorded goes in first, so a turn's snapshot doesn't count it as the turn's, and the turn's writes don't land in it.
    await pluginWrites.settle(project);
    return withCanvasLock(project.workspacePath, () => checkpoints.snapshot(project));
  });
  const projectWorking = (id: string) => publishing.has(id) || canvasStore.isProjectBusy(id);
  // A plugin's writes outside a turn get their own checkpoints and history entry.
  const pluginWrites = new PluginWrites({
    writes: projectWrites, checkpoints,
    // Plugin writes hold the workspace themselves, so this snapshot doesn't take it again.
    snapshot: async (project) => {
      if (await checkpoints.unfinished(project)) throw new Error("Recover the interrupted file restore before continuing.");
      return withCanvasLock(project.workspacePath, () => checkpoints.snapshot(project));
    },
    busy: (project) => agents.isProjectBusy(project.id) || projectWorking(project.id),
    announce: (project, version, changed) => events.publish(project.id, "workspace.restored", { version, changed }),
  });
  // The snapshots that the project's conversations and plugin changes name, which clearing the history keeps whole.
  // With `before`, only what an entry of that time or later names, and a plugin's snapshot written then or later.
  // `turns` then counts the turns that began before it and after any earlier clear, which lose their Undo.
  const checkpointHistory = async (project: ProjectState, before?: number) => {
    const history = { turns: 0 };
    const checkpointIds: string[] = [];
    const clearedBefore = before === undefined ? 0 : (await checkpoints.cleared(project)) ?? 0;
    // A plugin change is judged by when it was made: it can begin with a snapshot much older than itself.
    const plugins = await pluginWrites.snapshots(project, before);
    const named = new Set([
      ...await referencedSnapshots(sessionDirectory(project), before === undefined ? undefined : {
        before,
        turns: (taken, checkpointId) => {
          if (taken >= clearedBefore) {
            history.turns += 1;
            checkpointIds.push(checkpointId);
          }
        },
      }),
      ...plugins,
    ]);
    return { named, turns: history.turns, checkpointIds };
  };
  // At most once a day, after a run, the snapshots that no conversation names any more are removed. Removing the
  // project, Undo and Restore hold the workspace exclusively; a prune whose turn comes then is left for later.
  // When the user chose to clear the file history automatically, the prune also clears what is older than that.
  const pruneCheckpoints = async (project: ProjectState, interval = CHECKPOINT_PRUNE_INTERVAL_MS) => {
    const idle = () => !!projects.get(project.id) && !agents.isProjectBusy(project.id) && !projectWrites.isMutating(project.id);
    if (!idle()) return;
    try {
      const { autoClearDays } = await fileHistorySettings.get();
      const before = autoClearDays ? Date.now() - autoClearDays * 24 * 60 * 60 * 1000 : undefined;
      const earlier = await checkpoints.cleared(project);
      // What the user cleared before is not kept for being named: its turns can no longer be undone.
      // Read only when a prune is due, which is at most once a day: it reads every conversation of the project.
      const result = await checkpoints.prune(project, async () => {
        const cleared = await checkpoints.cleared(project);
        const boundary = before === undefined ? cleared : Math.max(before, cleared ?? 0);
        return (await checkpointHistory(project, boundary)).named;
      }, {
        interval,
        // A clear, unlike a prune, also waits for whatever else holds the workspace, as one the user asks for does.
        proceed: before === undefined ? idle : () => idle() && !projectWorking(project.id),
        before,
      });
      const cleared = await checkpoints.cleared(project);
      // An open conversation shows the turns of that time as ones that can no longer be undone.
      if (result && cleared !== undefined && cleared !== earlier) events.publish(project.id, "history.cleared", { before: cleared });
    } catch (err) {
      app.log.warn({ err, projectId: project.id }, "Could not prune checkpoints");
    }
  };
  /** One prune of each project in turn, such as when the file history is to be cleared automatically from now on. */
  const pruneAllCheckpoints = async (interval?: number) => {
    for (const project of projects.list()) await pruneCheckpoints(project, interval);
  };
  /** Each project's plugin game runtime, while its type declares one; its conversations share it. */
  const pluginGames = new Map<string, PluginGameRuntime>();
  const closePluginGame = (projectId: string) => {
    pluginGames.get(projectId)?.close();
    pluginGames.delete(projectId);
  };
  /** The runtime of a `"native"` type's plugin for `game_use`, made again when the project's type changes what it declares. */
  const pluginGameRuntime = async (project: ProjectState): Promise<PluginGameRuntime | undefined> => {
    const found = project.pluginType?.preview === "native"
      ? await projectGameUse(project.workspacePath, pluginServices).catch(() => undefined)
      : undefined;
    const existing = pluginGames.get(project.id);
    if (existing && found && existing.provider === found.provider && existing.version === found.version && isDeepStrictEqual(existing.spec, found.spec)) return existing;
    closePluginGame(project.id);
    if (!found) return undefined;
    const runtime = new PluginGameRuntime({
      ...found,
      hooks: projectGameHooks(project.workspacePath, pluginServices, found),
    });
    pluginGames.set(project.id, runtime);
    return runtime;
  };
  /**
   * A conversation's or outside session's own view of the project's game
   * runtime: its type's plugin's when it declares one, else the app's.
   */
  const ownedPlaytest = async (project: ProjectState, key: string) => {
    const plugin = await pluginGameRuntime(project);
    const runtime = plugin ?? options.playtestDriver;
    let owned = agentPlaytests.get(key);
    if (owned && (!runtime || !owned.wraps(runtime))) {
      agentPlaytests.delete(key);
      await owned.cleanup();
      owned = undefined;
    }
    if (!runtime) return undefined;
    if (!owned) {
      owned = new OwnedPlaytestDriver(runtime);
      agentPlaytests.set(key, owned);
    }
    return {
      driver: owned,
      resolveOpenTarget: plugin
        ? async (): Promise<GameUseOpenTarget> => ({ runtime: "plugin", provider: plugin.provider, projectPath: project.workspacePath })
        : (signal?: AbortSignal) => playtestTarget(project, signal),
      maxFrame: plugin?.spec.maxFrame,
    };
  };
  const projectForHostFolder = async (folder: string) => {
    const keys = await Promise.all(projects.list().map(async (project) => ({
      project,
      key: await projectFolderKey(project.workspacePath).catch(() => project.workspacePath),
    })));
    return keys.find((item) => item.key === folder)?.project;
  };
  /** Plugins' `context.game`: the game of the project their host serves, as game_use plays it. */
  const pluginGamesForPlugins = new PluginGameBridge(async (folder) => {
    const project = await projectForHostFolder(folder);
    if (!project) return undefined;
    const plugin = await pluginGameRuntime(project);
    if (plugin) return {
      runtime: plugin,
      provider: plugin.provider,
      target: async () => ({ runtime: "plugin", provider: plugin.provider, projectPath: project.workspacePath }),
      projectId: project.id,
    };
    const web = options.playtestDriver;
    return web && offersGameUse(project, web) ? { runtime: web, target: (signal) => playtestTarget(project, signal), projectId: project.id } : undefined;
  });
  pluginServices.native.serveGame(pluginGamesForPlugins);
  pluginServices.hosts.serveBrowser(async (folder, plugin, request, signal) => {
    // One of the plugin's own panels, shown in each of the project's open windows with the state its page hears.
    if (request.operation === "panel") {
      const issue = request.state === undefined ? undefined : panelStateIssue(request.state);
      if (issue) throw new Error(issue);
      const project = await projectForHostFolder(folder);
      if (!project) throw new Error("Project not found");
      await pluginServices.native.authorizePanelOpen(folder, plugin, request.panel, signal);
      // Shown, rather than only declared: a `when` may hide it in this project.
      if (!(await pluginServices.panels(project.workspacePath)).some((item) => item.plugin === plugin && item.id === request.panel))
        throw new Error(`${plugin}'s panel ${request.panel} isn't shown in this project: its \`when\` may hide it here`);
      signal.throwIfAborted();
      if (!openStreams.get(project.id)) throw new Error("The project isn't open in OhMyGame, so its panels can't show. Ask the person to open it.");
      // Only for a moment: a window that reconnects later shouldn't bring it forward again.
      events.publish(project.id, "plugin.panel.open", {
        plugin, panel: request.panel, expires: Date.now() + 15_000, ...(request.state !== undefined ? { state: request.state } : {}),
      });
      return;
    }
    const { url } = request;
    if (!isBrowserUrl(url)) throw new Error("A page needs a web address");
    const driver = options.browserDriver;
    if (!driver?.available) throw new Error("The browser is only in the desktop app");
    const project = await projectForHostFolder(folder);
    if (!project) throw new Error("Project not found");
    await pluginServices.native.authorizeBrowserOpen(folder, plugin, signal);
    signal.throwIfAborted();
    await driver.request({ projectId: project.id, operation: "open", url }, signal);
  });
  const librarySources = new LibrarySources(pluginServices, projects);
  const assetSearch = new AssetSearch(librarySources);
  /** Whether a plugin on in the project offers assets; its agents get `asset_search` only then. */
  const hasAssetSources = async (project: ProjectState) => (await librarySources.list(project.workspacePath, "en")).length > 0;
  /** Screenshots of a project's plugin panels for its agents, which its open desktop window takes. */
  const panelScreenshots = new PanelScreenshots({
    publish: (projectId, type, data) => events.publish(projectId, type, data),
    windows: (projectId) => openStreams.get(projectId) ?? 0,
    panels: async (projectId) => {
      const project = projects.get(projectId);
      return project ? (await pagePanels(project)).map(({ plugin, id, title }) => ({ plugin, id, title })) : [];
    },
  });
  /** OhMyGame's own tools for a conversation, the same for Pi and for a coding agent. */
  const projectAgentTools = async (project: ProjectState, conversation: StoredConversation) => {
    const playtest = await ownedPlaytest(project, `${project.id}:${conversation.summary.id}`);
    const sources = await hasAssetSources(project);
    return [...createAgentTools(
      project,
      tools,
      projects,
      (toolCallId, input, signal) => agents.askQuestionnaire(project.id, conversation.summary.id, toolCallId, input, signal),
      async (sourcePath) => {
        // The agent can't allow anything for the person; they approve what it asks for.
        const installed = await pluginServices.installPersonal(sourcePath, { consent: false });
        invalidatePluginSessions();
        return installed;
      },
      playtest,
      webSearch.enabled() ? (input, signal) => webSearch.search(conversation.summary.id, input, signal) : undefined,
      canvasStore,
      async (adapterId, options) => localMultiplayer.configure(
        project.id,
        adapterId,
        options,
        adapterId === "custom" ? await gameRulesFile(project) : undefined,
      ),
      () => localMultiplayer.gameServices(project.id),
      options.browserDriver,
      mediaModelsFor(project.id),
      sources ? (input, signal) => assetSearch.search(project.workspacePath, conversation.summary.id, input, signal) : undefined,
      sources ? (input, toolCallId, signal) => assetSearch.use(input, {
        conversation: conversation.summary.id,
        projectId: project.id,
        workspacePath: project.workspacePath,
        // A source's result is downloaded only once the person allows it in the conversation.
        approve: async (request, approvalSignal) => await agents.askApproval(project.id, conversation.summary.id, `asset:${toolCallId}`, request, approvalSignal) !== "deny",
      }, signal) : undefined,
      panelScreenshots,
      // Within the turn, whose snapshots Undo uses.
      (id) => pluginServices.forkPlugin(project.workspacePath, id),
    ), ...await pluginSetup.agentTools(project)];
  };
  const playtestTarget = async (project: ProjectState, signal?: AbortSignal): Promise<GameUseOpenTarget> => {
    // An agent asked to play it, for the person: that is the project in use, as Play is.
    await engageProject(project);
    await restoreLocalMultiplayer(project);
    // Until the playtest page connects and holds its own lease, this one keeps
    // the preview from counting as unused.
    const url = await previews.holdWhile(project, "playtest:opening", () => previews.ensureStarted(project, false), signal);
    return { runtime: "web", url: previewPageUrl(url, "playtest") };
  };
  /** OhMyGame's tools for agents outside the app; playtest windows belong to their MCP session. */
  const externalMcp = new ExternalMcpService({
    dataDirectory,
    toolHooks: (project) => pluginHooks.tools(project.workspacePath),
    projects: () => projects.list(),
    tools: async (project, sessionId) => createAgentTools(
      project, tools, projects, undefined, undefined,
      await ownedPlaytest(project, `${project.id}:external:${sessionId}`),
      undefined, canvasStore, undefined, undefined, options.browserDriver, mediaModelsFor(project.id),
      await hasAssetSources(project) ? (input, signal) => assetSearch.search(project.workspacePath, `external:${sessionId}`, input, signal) : undefined,
      // An outside agent has no OhMyGame conversation to ask the person in, so it can't add a source's result.
      undefined,
      panelScreenshots,
      // Not part of an OhMyGame turn, so a change of its own.
      async (id) => (await pluginWrites.run(project, { plugin: id, action: "fork", title: "Copy the plugin into the project" },
        () => pluginServices.forkPlugin(project.workspacePath, id))).result,
    ),
    // An outside agent's call isn't part of an OhMyGame turn, so it is a change of its own.
    pluginTools: async (project) => (await pluginServices.agentTools(project.workspacePath)).map((tool) => ({
      ...tool,
      execute: async (...args: Parameters<typeof tool.execute>) => (await pluginWrites.run(
        project,
        { plugin: tool.namespace?.name.replace("__", "/") ?? tool.name, action: `tool:${tool.name}`, title: tool.label ?? tool.name },
        () => tool.execute(...args),
      )).result,
    })),
    catalog: () => {
      // Only the schemas are read. game_use lists what any runtime takes; a
      // project's own accepts a subset.
      const placeholder: ProjectState = { id: "", name: "", type: "web-game", updatedAt: "", workspacePath: "", preview: { status: "stopped" } };
      return [
        ...createAgentTools(placeholder, tools, projects, undefined, undefined, undefined, undefined, canvasStore, undefined, undefined, options.browserDriver, mediaModelsFor(placeholder.id), (input, signal) => assetSearch.search(placeholder.workspacePath, "catalog", input, signal), undefined, panelScreenshots, () => Promise.reject(new Error("No project"))),
        createGameUseTool(options.playtestDriver ?? UNAVAILABLE_GAME_RUNTIME, () => playtestTarget(placeholder), { catalog: true }),
      ];
    },
    release: async (projectId, sessionId) => {
      const key = `${projectId}:external:${sessionId}`;
      await agentPlaytests.get(key)?.cleanup();
      agentPlaytests.delete(key);
    },
  });
  const externalAgentSettings = async (): Promise<ExternalAgentSettings> => ({
    enabled: externalMcp.enabled,
    ...(options.externalMcpLauncher ? { launcher: options.externalMcpLauncher } : {}),
    skillDirectory: options.externalAgentSkillDirectory ?? path.join(repositoryRoot, "integrations", "skills", "ohmygame-studio"),
    recent: externalMcp.recentClients(),
  });
  /** The Skills the person installs: for every project in the data folder, for one in its `.agents/skills`. */
  const skillLibrary = new SkillLibrary(path.join(dataDirectory, "skill-library"), {
    gitHubCommit: (repository, ref) => pluginSources.gitHubCommit(repository, ref),
    downloadGitHub: (repository, commit, file, maxBytes) => pluginSources.downloadGitHub(repository, commit, file, maxBytes),
  });
  /**
   * Skills from the plugins on in the project, then those installed for every
   * project that it hasn't turned off. Claude Code and plugin agents also get
   * the project's `.agents/skills`, which Pi, Codex and OpenCode discover.
   */
  const projectPluginSkills = async (project: ProjectState, runtime?: AgentRuntimeId) => [
    ...await pluginServices.skills(project.workspacePath).catch(() => []),
    ...await skillLibrary.sessionSkills(project.workspacePath,
      runtime !== undefined && (runtime === "claude-code-cli" || !isBuiltInAgentRuntimeId(runtime)), projectKindOf(project)).catch(() => []),
  ];
  /** The MCP servers a project's sessions start: the person's connections, then its plugins'. */
  const projectMcp = async (project: ProjectState): Promise<EffectiveMcpConfig> => ({
    mcpServers: { ...connections.effective(project.type).mcpServers, ...await pluginServices.mcpServers(project.workspacePath).catch(() => ({})) },
  });
  /** Stops a session's MCP calls once one of the servers it started with is turned off or changed. */
  const projectMcpGuard = (project: ProjectState, started: EffectiveMcpConfig): McpGuard => async () => {
    const now = (await projectMcp(project)).mcpServers;
    return Object.entries(started.mcpServers).some(([name, definition]) => !isDeepStrictEqual(now[name], definition))
      ? "The project's plugins changed during this turn, so their MCP tools are unavailable until the next message."
      : undefined;
  };
  const conversationToolHooks = (project: ProjectState, conversation: StoredConversation) => pluginHooks.tools(
    project.workspacePath,
    async (plugin, call, reason, signal, remember) => {
      const decision = await agents.askApproval(project.id, conversation.summary.id,
        `plugin:${plugin}:${call.callId}`, pluginToolApprovalRequest(plugin, call, reason, remember), signal);
      return decision === "allow-always" ? "allow-always" : decision === "allow";
    },
  );
  /**
   * A coding agent CLI's Skills: OhMyGame's, which are staged for it, then the
   * project's own that this agent reads by itself. An agent from a plugin gets
   * what Pi finds, as its project folders are not known.
   */
  const nativeSkills = async (project: ProjectState, runtime: AgentRuntimeId, resolvePlugins = () => projectPluginSkills(project, runtime)) => {
    if (!isBuiltInAgentRuntimeId(runtime))
      return { catalog: await loadPiSkills(project.workspacePath, piAgentDirectory, resolvePlugins), projectSkills: [] };
    const [ohmygame, own] = await Promise.all([
      loadOhMyGameSkills(project.workspacePath, piAgentDirectory, resolvePlugins),
      loadProjectSkills(runtime, project.workspacePath),
    ]);
    const names = new Set(ohmygame.map((skill) => skill.name));
    const projectSkills = own.filter((skill) => !names.has(skill.name));
    return {
      catalog: [...ohmygame, ...projectSkills.map(({ name, displayName, description }) => ({ name, ...(displayName ? { displayName } : {}), description, fromProject: true as const }))],
      projectSkills,
    };
  };
  /** A conversation run by a coding agent CLI, kept in the same session file and checkpoints as Pi's. */
  const createNativeSession = async (project: ProjectState, conversation: StoredConversation, runtime: AgentRuntimeId, modelId: string) => {
    const registrations = projectPluginSkills(project, runtime);
    const [pluginSkills, ownSkills, skills, effectiveMcp, reasoningLevel, fastMode] = await Promise.all([
      registrations,
      skillFolders(path.join(piAgentDirectory, "skills")),
      nativeSkills(project, runtime, () => registrations).catch(() => ({ catalog: [], projectSkills: [] })),
      projectMcp(project),
      conversations.nativeReasoningLevel(project, conversation, { provider: runtime, id: modelId }),
      conversations.nativeFastMode(project, conversation, { provider: runtime, id: modelId }),
    ]);
    const profileId = isAccountRuntimeId(runtime) ? await conversations.accountProfileId(project, conversation, runtime) : undefined;
    const model = await agentRuntimes.model(runtime, modelId, profileId);
    const effort = nativeEffort(model, reasoningLevel);
    return agentRuntimes.createSession({
      runtime,
      ...(profileId ? { profileId } : {}),
      model: modelId,
      ...(effort ? { reasoningLevel: effort } : {}),
      ...(fastMode && model?.fastMode ? { fastMode: true } : {}),
      ...(model?.contextWindow ? { contextWindow: model.contextWindow } : {}),
      workspacePath: project.workspacePath,
      sessionManager: conversations.open(project, conversation),
      toolHooks: conversationToolHooks(project, conversation),
      tools: [...await projectAgentTools(project, conversation), ...await pluginServices.agentTools(project.workspacePath)],
      saveGeneratedImage: (fileName, bytes, prompt) => projects.addGeneratedAsset(project.id, fileName, bytes, { prompt }),
      pluginMcp: { config: effectiveMcp, host: pluginMcpHost, agentDir: piAgentDirectory, guard: projectMcpGuard(project, effectiveMcp) },
      skillDirectories: [...pluginSkillFolders(pluginSkills), ...ownSkills],
      instructions: appendSystemPromptForProject({ ...project, pluginInstructions: await pluginServices.instructions(project.workspacePath), userInstructions: await agentInstructions.get() }).join("\n\n"),
      snapshotBeforeMessage: () => snapshotWorkspace(project),
      turnNotice: () => readWorkspaceNotice(project),
      requestUserInput: (input, { callId, signal, ...options }) => agents.askQuestionnaire(project.id, conversation.summary.id, callId, input, signal, { persist: true, ...options }),
      requestApproval: (details, toolCallId, signal) => agents.askApproval(project.id, conversation.summary.id, toolCallId, details, signal),
      onNativeActivity: (activity) => events.publish(project.id, "agent.nativeActivity.changed", { activity }, { conversationId: conversation.summary.id }),
      skills: () => skills.catalog,
      projectSkills: skills.projectSkills,
    });
  };
  const limitContinuations = new LimitContinuations(async (projectId, conversationId) => {
    const project = projects.get(projectId);
    const conversation = project && await conversations.get(project, conversationId);
    if (!project || !conversation) return undefined;
    const provider = (await conversations.model(project, conversation))?.provider;
    if (!isAgentRuntimeId(provider) || !modelProviderEnabled(provider)) return undefined;
    if (project.pluginType && !(await pluginServices.projectReady(project.workspacePath, project.pluginType.id, "en")).ready) return undefined;
    const profileId = isAccountRuntimeId(provider) ? await conversations.accountProfileId(project, conversation, provider) : undefined;
    return {
      account: `${provider}\n${profileId ?? ""}`,
      limits: agentRuntimes.cachedLimits(provider, profileId),
      enabled: agentRuntimes.settings.get(provider).autoContinue,
      projectBusy: agents.isProjectBusy(projectId),
      send: () => {
        agents.prompt(project, conversation, LIMIT_RESUME_PROMPT);
        void projects.touch(project.id).catch((cause: unknown) => app.log.warn({ err: cause }, "failed to record project activity"));
      },
    };
  });
  agentRuntimes.onLimitsReported = () => limitContinuations.limitsReported();
  const scheduledMessages = new ScheduledMessages(dataDirectory, async (projectId, conversationId, prompt) => {
    const project = projects.get(projectId);
    const conversation = project && await conversations.get(project, conversationId);
    if (!project || !conversation) return undefined;
    const model = await conversations.model(project, conversation);
    if (project.pluginType && !(await pluginServices.projectReady(project.workspacePath, project.pluginType.id, "en")).ready) return () => false;
    // The person scheduled it, so it starts a project from elsewhere as a message they send does,
    // before its session starts, so that has the plugins the project carries.
    if (await engageProject(project)) void previews.automatic(project).catch(() => {});
    return () => {
      if ((model && !modelProviderEnabled(model.provider)) || agents.isProjectBusy(projectId)) return false;
      agents.prompt(project, conversation, prompt);
      // The message has gone, so nothing after this may read as a failure to send it.
      void (async () => {
        const titled = conversations.setInitialTitle(project, conversationId, prompt);
        if (titled) publishConversationRenamed(titled);
        projectNaming.start(project, prompt, model);
        await projects.touch(project.id);
      })().catch((cause: unknown) => app.log.warn({ err: cause }, "failed to record a scheduled message"));
      return true;
    };
  }, (projectId, conversationId, messages) => events.publish(projectId, "scheduled.changed", { messages }, { conversationId }));
  agents = new AgentManager(events, {
    questionTimeoutSeconds: () => questionnaireSettings.seconds,
    onActivityChange: notifyProjectActivity,
    onMcpToolFailed: (server, tool, message) => {
      const plugin = pluginServices.mcpServerPlugin(server);
      if (plugin) pluginServices.logs.add(plugin, { level: "error", source: "mcp", text: `MCP tool ${tool} failed: ${message || "no details"}` });
    },
    errorDiagnostics: () => {
      const route = networkSettings.get().active;
      return { network: { source: route.source, ...(route.httpsProxy ? { proxyUrl: route.httpsProxy } : {}) } };
    },
    ...(options.createSession ? {} : {
      loadSkills: async (project, conversation) => {
        const provider = (await conversations.model(project, conversation))?.provider;
        return isAgentRuntimeId(provider)
          ? (await nativeSkills(project, provider)).catalog
          : loadPiSkills(project.workspacePath, piAgentDirectory, () => projectPluginSkills(project));
      },
    }),
    createSession: options.createSession ?? (async (project, conversation) => {
      const selected = await conversations.model(project, conversation);
      if (!selected) throw new Error("Select an available model before sending a prompt.");
      if (isAgentRuntimeId(selected.provider)) return createNativeSession(project, conversation, selected.provider, selected.id);
      const modelRuntime = await getModelRuntime();
      if (!providerEnabled(selected.provider)) throw new Error(`Provider ${selected.provider} is disabled. Enable it in Settings to continue.`);
      const model = resolveModel(modelRuntime, modelRuntime.getModel(selected.provider, selected.id));
      if (!model || !modelRuntime.hasConfiguredAuth(selected.provider)) {
        throw new Error(`The selected model ${selected.provider}/${selected.id} is not available`);
      }
      const effectiveMcp = await projectMcp(project);
      const toolHooks = conversationToolHooks(project, conversation);
      const mcpTools = new Set<string>();
      return createPiSession(
        { ...project, pluginInstructions: await pluginServices.instructions(project.workspacePath), userInstructions: await agentInstructions.get() },
        conversations.open(project, conversation),
        [...await projectAgentTools(project, conversation), ...await pluginServices.agentTools(project.workspacePath)],
        modelRuntime,
        model,
        piAgentDirectory,
        () => projectPluginSkills(project),
        Object.keys(effectiveMcp.mcpServers).length ? { factory: await pluginMcpHost.extension(effectiveMcp, { guard: projectMcpGuard(project, effectiveMcp), toolHooks, toolNames: mcpTools }), host: pluginMcpHost } : undefined,
        (provider) => providerModelSettings.responsesTransport(provider),
        () => snapshotWorkspace(project),
        { hooks: toolHooks, mcpTools },
      );
    }),
    activeToolNames: (mode, session) => {
      const registered = session.getAllTools?.().map((tool) => tool.name) ?? [];
      return projectPiToolNames(mode, TOOL_IDS, registered, webSearch.enabled());
    },
    onLimitChange: (projectId, conversationId, limitReached) => limitContinuations.changed(projectId, conversationId, limitReached),
    onRunFinished: async (project, conversationId) => {
      await agentPlaytests.get(`${project.id}:${conversationId}`)?.cleanup();
    },
    checkpoints: {
      snapshot: snapshotWorkspace,
      changed: (project, from, to) => checkpoints.summarize(project, from, to),
    },
    onRunCompleted: (project) => {
      void previews.automatic(project, true).catch(() => {});
      void pluginServices.copiesMayHaveAppeared(project.workspacePath).catch(() => {});
      void pruneCheckpoints(project);
    },
    onTurnEnded: (project, end) => {
      // An agent that wrote the project's own Skills, as when asked to save one: its sessions read them again.
      if (end.changes.some(({ path }) => path.startsWith(".agents/skills/"))) agents.invalidateProjectSessions(project.id);
      void pluginHooks.notify(project.workspacePath, "turn.completed", {
        conversationId: end.conversationId,
        status: end.status,
        changes: end.changes.slice(0, HOOK_CHANGES_MAX).map(({ path, kind }) => ({ path, kind })),
      });
    },
  });
  const invalidatePluginSessions = () => {
    for (const project of projects.list()) agents.invalidateProjectSessions(project.id);
  };
  // A session's plugin tools are fixed when it starts; a change to them starts fresh sessions.
  pluginServices.onChange(invalidatePluginSessions);
  // So are its Skills: a change for every project restarts every project's sessions, one for a project its own.
  skillLibrary.onChange((folder) => {
    if (!folder) return invalidatePluginSessions();
    void projectAtFolder(folder).then((project) => project && agents.invalidateProjectSessions(project.id));
  });
  // Model providers from installed plugins join the model runtime and follow
  // their plugins and keys; a project's file doesn't change them.
  const pluginModelProviders = new PluginModelProviders(pluginServices, options.modelDiscoveryFetch);
  const pluginMediaProviders = new PluginMediaProviders(pluginServices, options.imageFetch,
    (plugin, message) => app.log.info({ plugin }, `Media adapter: ${message}`), new PluginMediaModelChoices(dataDirectory), dataDirectory);
  const syncPluginModelProviders = async () => {
    // Joins the queue now, so a list asked for after a change waits for it.
    const changed = await pluginModelProviders.sync(getModelRuntime());
    const runtime = await getModelRuntime();
    for (const id of changed) {
      catalogRefresh.invalidate(id);
      void catalogRefresh.refresh(runtime, id, true).catch(() => {});
    }
    if (changed.length) invalidatePluginSessions();
  };
  // Set once startup has loaded the provider settings the model runtime reads.
  let pluginModelProvidersReady: Promise<void> | undefined;
  pluginServices.onChange((folder) => {
    if (!folder && pluginModelProvidersReady) void syncPluginModelProviders().catch((err: unknown) => app.log.warn({ err }, "Could not update the plugins' model providers"));
  });
  // Coding agents from installed plugins join Settings → Agents the same way.
  let pluginAgentsQueue: Promise<void> = Promise.resolve();
  const syncPluginAgents = () =>
    agentRuntimes.pluginAgentsChanging(pluginAgentsQueue = pluginAgentsQueue.then(async () => {
      for (const id of setPluginAgentDefinitions(pluginAgentDefinitions(await pluginServices.installed())))
        agentRuntimes.forget(id);
    }).catch((err: unknown) => app.log.warn({ err }, "Could not update the plugins' coding agents")));
  pluginServices.onChange((folder) => {
    if (!folder) void syncPluginAgents();
  });
  // A package update can change how the plugin's project type previews.
  async function syncPluginType(project: ProjectState): Promise<void> {
    if (!project.pluginType) return;
    const recorded = await projectKindAt(project.workspacePath, pluginServices).catch(() => undefined);
    if (recorded?.pluginType) await projects.setPluginType(project.id, recorded.pluginType);
  }
  pluginServices.onChange((folder) => {
    for (const project of projects.list()) {
      if (folder && !projectIsAt(project, folder)) continue;
      void syncPluginType(project).catch((err) => app.log.warn({ err, projectId: project.id }, "Could not update the project's plugin type"));
    }
  });
  // An open project reads its plugins' panels and commands again, as after an
  // edit to its ohmygame.json. Those reads wait for the bundled plugins, so
  // indexing them at startup isn't a change a project needs to hear about.
  void pluginServicesReady.then(() => pluginServices.onChange((folder) => {
    for (const project of projects.list())
      if (!folder || projectIsAt(project, folder)) events.publish(project.id, "project.plugins.changed", {});
  }));
  // Plugins' hooks: notifications, tool gates and image changes.
  const projectAt = (folder: string) => projects.list().find((project) => project.workspacePath === folder);
  const pluginToolApprovals = new PluginToolApprovals(dataDirectory);
  const pluginHooks = new PluginHooks({
    approvals: pluginToolApprovals,
    resolve: (folder) => pluginServices.resolve(folder),
    native: pluginServices.native,
    onNotice: (folder, notice) => {
      const project = projectAt(folder);
      if (project) events.publish(project.id, "plugin.notice", notice);
    },
    onError: (plugin, event, err) => {
      app.log.warn({ err, plugin, event }, "A plugin hook failed");
      // The extension host logs a hook that failed in it; an answer the app can't use is logged here.
      if (!(err instanceof ExtensionHostError))
        pluginServices.logs.add(plugin, { level: "error", source: "call", text: `Hook ${event} failed: ${err instanceof Error ? err.message : String(err)}` });
    },
  });
  tools.setImageHook(async (input, projectId) => {
    const project = projects.get(projectId);
    return project ? pluginHooks.beforeImage(project.workspacePath, input) : input;
  });
  projects.onAssetAdded = (project, asset) => void pluginHooks.notify(project.workspacePath, "asset.added", asset);
  const fileWatches = new ProjectFileWatches((folder, change) => {
    const project = projectAt(folder);
    if (!project) return;
    events.publish(project.id, "project.files.changed", change);
    void pluginHooks.notify(folder, "files.changed", change);
  });
  /** How many event streams each project has open: it is open in the app while it has one. */
  const openStreams = new Map<string, number>();
  /** Watches an open project's files while one of its plugins wants to know when they change. */
  const syncFileWatch = async (folder: string) => {
    const wanted = await pluginHooks.wantsFiles(folder);
    const project = projectAt(folder);
    if (project && openStreams.has(project.id)) fileWatches.set(folder, wanted);
    else fileWatches.close(folder);
  };
  pluginServices.onChange((folder) => {
    for (const project of projects.list())
      if ((!folder || projectIsAt(project, folder)) && (fileWatches.watching(project.workspacePath) || folder))
        void syncFileWatch(project.workspacePath);
  });
  /** Packs the project for export or publishing, and tells its plugins before and after. */
  /**
   * Tells plugins a build started; the result reports how it ended, once. Publishing builds
   * before the game's record exists and packages after, so its build ends in two steps.
   */
  const startBuild = (project: ProjectState, purpose: "export" | "publish") => {
    void pluginHooks.notify(project.workspacePath, "build.started", { purpose });
    let ended = false;
    return {
      succeeded(artifact: GameArchive): GameArchive {
        if (!ended) void pluginHooks.notify(project.workspacePath, "build.completed", { purpose, status: "succeeded", bytes: artifact.byteLength });
        ended = true;
        return artifact;
      },
      failed(cause: unknown): void {
        if (!ended) void pluginHooks.notify(project.workspacePath, "build.completed", { purpose, status: "failed", error: cause instanceof Error ? cause.message : String(cause) });
        ended = true;
      },
    };
  };
  const buildArtifact = async (project: ProjectState, purpose: "export" | "publish", build: () => Promise<GameArchive>): Promise<GameArchive> => {
    const report = startBuild(project, purpose);
    try {
      return report.succeeded(await build());
    } catch (cause) {
      report.failed(cause);
      throw cause;
    }
  };
  const app = Fastify({
    logger: options.logger ? daemonLoggerOptions() : false,
    logController: new LogController({ disableRequestLogging: true }),
    // First-run plugin extraction can exceed Fastify's default 10s on Windows.
    pluginTimeout: 60_000,
    // A plugin's id, up to 129 characters, is one encoded route parameter.
    routerOptions: { maxParamLength: 300 },
    ajv: { customOptions: { coerceTypes: false } },
  });
  if (options.logger) {
    logFailedRequests(app);
    const activity = new ActivityLog(app.log);
    tools.setLogger(app.log);
    events.subscribeAll((event) => activity.event(event));
  }
  projectWrites.install(app);
  const canvasStore = registerCanvasRoutes(app, { projects, tools, mediaMigrations, writes: projectWrites, audio: options.audioGenerator ?? providerAudio, plugins: canvasPluginRunner({ native: pluginServices.native, projects }) });
  registerConnectionRoutes(app, { connections, invalidate: invalidatePluginSessions });
  registerSkillRoutes(app, {
    library: skillLibrary,
    leavingEveryProject: (name) => preinstalledSkills.markRemoved(name),
    market: new SkillMarket({
      url: options.skillIndexUrl,
      directory: path.join(dataDirectory, "skill-library"),
      ...(options.pluginSourceNetwork ? { fetch: options.pluginSourceNetwork.fetch } : {}),
      ...(options.pluginMarketKeys ? { keys: options.pluginMarketKeys } : {}),
    }),
    project: (id) => {
      const found = projects.get(id);
      return found && {
        folder: found.workspacePath,
        initialType: (CORE_PROJECT_TYPES as readonly string[]).includes(found.type) ? found.type : "general",
      };
    },
    // Plugin Builder drafts are projects too, but not the person's games.
    projects: () => projects.list().filter((project) => project.type !== "plugin").map((project) => project.id),
  });
  const pluginSetup = new PluginSetupManager(dataDirectory, piAgentDirectory, pluginMcpHost, pluginServices, invalidatePluginSessions, {
    create: (name, workspacePath) => projects.create(name, "plugin", workspacePath),
    get: (projectId) => projects.get(projectId),
    remove: async (project) => { await removeProject(project); },
    busy: (projectId) => agents.isProjectBusy(projectId),
    exclusive: (projectId, operation) => projectWrites.exclusive(projectId, operation),
  });
  registerPluginSetupRoutes(app, pluginSetup);
  pluginSetup.serveCaptures((projectId, data) => events.publish(projectId, "plugin.draft.capture", data));
  const pageTools = new PluginPageTools({
    publish: (projectId, type, data) => events.publish(projectId, type, data),
    windows: (projectId) => openStreams.get(projectId) ?? 0,
  });
  pluginServices.servePageTools(async (entry, tool, call) => {
    const project = await projectAtFolder(call.folder);
    if (!project) throw new PageToolError(`${entry.id}'s ${tool.name} runs in its panel, and this folder isn't a project in OhMyGame`, 409);
    return pageTools.call({
      projectId: project.id,
      plugin: entry.id,
      version: entry.version,
      panel: tool.panel,
      tool: tool.name,
      input: call.input ?? {},
      ...(call.signal ? { signal: call.signal } : {}),
      ...(tool.timeoutSeconds ? { timeoutMs: tool.timeoutSeconds * 1000 } : {}),
      ...(call.onProgress ? { onProgress: (message: string) => call.onProgress!(message) } : {}),
    });
  });
  pluginSetup.serveChanges((projectId) => events.publish(projectId, "project.plugins.changed", {}));
  // A draft's page runs one of its own commands in the preview, as an installed plugin's page does:
  // its code runs once the person allowed it, and a command that may change files is one change they can undo.
  app.post<{ Params: { id: string }; Body: { command: string; input?: unknown } }>("/plugins/setup-sessions/:id/page-commands", {
    schema: { body: { type: "object", additionalProperties: false, required: ["command"], properties: { command: { type: "string", minLength: 1, maxLength: 200 }, input: {} } } },
  }, async (request, reply) => {
    const { id } = request.params;
    const summary = await pluginSetup.read(id).catch(() => undefined);
    const project = summary && projects.get(summary.projectId);
    if (!project) return reply.code(404).send({ error: "Plugin workspace not found" });
    const command = await pluginSetup.draftCommand(id, request.body.command);
    if (!command) return reply.code(404).send({ error: `The draft has no command ${request.body.command}` });
    if (!command.code) return reply.code(409).send({ error: `${request.body.command} runs in the app, not in the draft's code` });
    const refusal = await pluginSetup.runRefusal(id).catch((cause: unknown) => cause instanceof Error ? cause.message : String(cause));
    if (refusal) return reply.code(409).send({ error: refusal });
    const abort = new AbortController();
    request.raw.once("close", () => { if (!reply.raw.writableEnded) abort.abort(); });
    const run = async () => {
      const outcome = await pluginSetup.runDraft(id, { command: request.body.command }, request.body.input, abort.signal);
      if (!outcome.ok) throw new DraftRunFailure(outcome);
      return outcome.result;
    };
    try {
      if (!command.changesFiles) return { result: await run() };
      const { result, change } = await pluginWrites.run(project, { plugin: draftPlugin(id), action: `command:${request.body.command}`, title: request.body.command }, run);
      return { result, ...(change ? { change } : {}) };
    } catch (cause) {
      if (cause instanceof PluginChangeError) return reply.code(cause.statusCode).send({ error: cause.message });
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  // The person tries a draft's code from its Overview: one change of the workspace they can undo, like a command's.
  app.post<{ Params: { id: string }; Body: { tool?: string; command?: string; hook?: string; input?: unknown } }>("/plugins/setup-sessions/:id/run", {
    schema: { body: { type: "object", additionalProperties: false, minProperties: 1, maxProperties: 2, properties: {
      tool: { type: "string", minLength: 1, maxLength: 200 }, command: { type: "string", minLength: 1, maxLength: 200 }, hook: { type: "string", minLength: 1, maxLength: 200 }, input: {},
    }, oneOf: [{ required: ["tool"] }, { required: ["command"] }, { required: ["hook"] }] } },
  }, async (request, reply) => {
    const { input, ...named } = request.body;
    const summary = await pluginSetup.read(request.params.id).catch(() => undefined);
    const project = summary && projects.get(summary.projectId);
    if (!project) return reply.code(404).send({ error: "Plugin workspace not found" });
    const name = named.tool ?? named.command ?? named.hook!;
    // Refused before anything is recorded, so a run that can't happen takes no snapshot.
    const refusal = await pluginSetup.runRefusal(request.params.id).catch((cause: unknown) => cause instanceof Error ? cause.message : String(cause));
    if (refusal) return reply.code(409).send({ error: refusal });
    // Closing the page, or leaving it, stops the run.
    const abort = new AbortController();
    request.raw.once("close", () => { if (!reply.raw.writableEnded) abort.abort(); });
    try {
      const { result } = await pluginWrites.run(project, { plugin: draftPlugin(request.params.id), action: "draft-run", title: `Try ${name}` }, async () => {
        const run = await pluginSetup.runDraft(request.params.id, named as DraftRunTarget, input, abort.signal);
        // A run that failed after changing files is kept as one that failed.
        if (!run.ok) throw new DraftRunFailure(run);
        return run;
      });
      return result;
    } catch (cause) {
      if (cause instanceof DraftRunFailure) return cause.run;
      if (cause instanceof PluginChangeError) return reply.code(cause.statusCode).send({ error: cause.message });
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  registerPluginIconRoutes(app, async (id) => {
    if (!isPluginId(id)) return undefined;
    await pluginServices.ready();
    const entry = pluginServices.index.get(id);
    return entry?.manifest.icon ? readPluginIconAsset(entry.root, { type: "asset", path: entry.manifest.icon }) : undefined;
  }, async (id, index) => {
    if (!isPluginId(id)) return undefined;
    await pluginServices.ready();
    const entry = pluginServices.index.get(id);
    const screenshot = entry?.manifest.screenshots?.[index];
    return entry && screenshot ? readPluginScreenshot(entry.root, screenshot.path) : undefined;
  }, async (providerId) => {
    const file = pluginModelProviders.iconFile(providerId);
    return file ? readPluginIconAsset(file.root, { type: "asset", path: file.path }) : undefined;
  }, async (agentId) => {
    await pluginServices.ready();
    const file = pluginAgentIconFile(await pluginServices.installed(), agentId);
    return file ? readPluginIconAsset(file.root, { type: "asset", path: file.path }) : undefined;
  }, async (id, typeId) => {
    if (!isPluginId(id)) return undefined;
    await pluginServices.ready();
    const entry = pluginServices.index.get(id);
    if (!entry || pluginServices.grants.plugin(entry.id)?.enabled === false) return undefined;
    const cover = entry.manifest.contributes?.projectTypes?.find((type) => type.id === typeId)?.cover;
    return cover ? readPluginScreenshot(entry.root, cover) : undefined;
  });

  app.addContentTypeParser("image/webp", { parseAs: "buffer", bodyLimit: MAX_PROJECT_COVER_BYTES }, (_request, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: LIBRARY_UPLOAD_MAX_BYTES }, (_request, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser("application/vnd.ohmygame.attachment", { bodyLimit: MAX_AGENT_ATTACHMENT_BYTES }, (_request, payload, done) => {
    done(null, payload);
  });
  // Project archives stream to disk; importProjectArchive also counts the bytes of uploads without a length.
  app.addContentTypeParser(PROJECT_ARCHIVE_CONTENT_TYPE, { bodyLimit: PROJECT_ARCHIVE_MAX_BYTES }, (_request, payload, done) => {
    done(null, payload);
  });

  // Damaged or newer image settings fall back to the default connection instead of blocking startup.
  const loadOpenAIImages = () => openAIImages.load().catch((err) => app.log.warn({ err }, "Could not load OpenAI image settings"));
  app.addHook("onReady", async () => {
    await questionnaireSettings.get();
    await networkSettings.load();
    // Runs before any model lookup so saved Azure sign-ins resolve under Pi's current provider ID.
    await migrateAzureProviderId(piAgentDirectory, dataDirectory).catch((err) => app.log.warn({ err }, "Could not migrate Azure provider settings"));
    // A damaged welcome preference must not prevent projects from opening.
    await onboarding.load().catch((err) => app.log.warn({ err }, "Could not load onboarding state"));
    await Promise.all([projects.load((projectDirectory, cause) => {
      app.log.warn({ err: cause, projectDirectory }, "Could not load project; skipped during startup");
    }), tools.load(), pluginConfiguration.load(),
      pluginMarketSettings.load().then(() => {
        pluginMarket.setSources(pluginMarketSettings.sources());
        pluginMarket.setDownload(pluginMarketSettings.downloads());
      }, (err) => app.log.warn({ err }, "Could not load the plugin market's sources")),
      connections.load(), preinstalledPlugins.load(), webSearchSettings.load(), openAIEndpoint.load(), loadOpenAIImages(),
      ...native3DProviders.filter(([id]) => !retiredNative3D.includes(id)).map(([, , store]) => store.load()),
      seedanceSettings.load(), minimaxSettings.load(),
      ...(mediaMigrations.doubao ? [] : [doubaoVoiceSettings.load()]),
      ...(mediaMigrations.elevenlabs ? [] : [elevenLabsSettings.load()]),
      providerModelSettings.load(), externalMcp.load(), agentRuntimes.load().catch((err) => app.log.warn({ err }, "Could not load coding agent settings"))]);
    await Promise.all(projects.list().map(async (project) => { projectWrites.initialize(project.id, await readWorkspaceVersion(project)); }));
    // Read before pages can reach a project, and landed once plugins are known, so a panel's access is checked first.
    await pendingWrites.load();
    void pluginServicesReady.then(() => pendingWrites.start());
    // Projects not run for a while are cleared too, at most once a day each, when the history is cleared automatically.
    void fileHistorySettings.get().then(({ autoClearDays }) => autoClearDays ? pruneAllCheckpoints() : undefined);
    await Promise.all(projects.list().map((project) => syncPluginType(project).catch((err) => app.log.warn({ err, projectId: project.id }, "Could not update the project's plugin type"))));
    for (const error of await preinstalledPlugins.seed(pluginServices, pluginSources)) app.log.warn(error);
    for (const error of await preinstalledSkills.seed(skillLibrary, {
      // Removed and not added back, or off everywhere and not turned on in any project.
      off: async (id) => {
        if (!pluginServices.index.versions(id).length) return await preinstalledPlugins.wasRemoved(id.split("/")[1]!);
        if (pluginServices.grants.plugin(id)?.everyProject !== false) return false;
        for (const project of projects.list()) {
          const read = await readProjectFile(project.workspacePath).catch(() => undefined);
          if (read?.ok && read.file.plugins?.[id] !== undefined && read.file.plugins[id] !== false) return false;
        }
        return true;
      },
      keepOffWhereInherited: async (id) => {
        if (pluginServices.grants.plugin(id)?.everyProject !== false) return;
        await keepRetiredPluginOff(id, projects.list().map((project) => {
          // A plugin's type names its plugin, at the installed version, as `setProjectPlugin` writes it.
          const owner = project.pluginType ? projectTypePlugin(project.pluginType.id) : undefined;
          return {
            folder: project.workspacePath,
            initial: project.pluginType && owner
              ? { type: project.pluginType.id, plugins: { [owner]: pluginServices.index.get(owner)?.version ?? true } }
              : { type: (CORE_PROJECT_TYPES as readonly string[]).includes(project.type) ? project.type : "general" },
          };
        }));
      },
      uninstall: (id) => pluginServices.uninstall(id),
    })) app.log.warn(error);
    await moveVendorsToPlugins();
    // Plugins are checked for updates once at startup and when the Plugins page opens. Those from the market
    // that run no code of their own and ask for nothing new update now; the rest wait for the person.
    void pluginUpdates.check().then(async (updates) => {
      const updated = await pluginSources.updateQuietly(updates, (id, err) => app.log.warn({ err, plugin: id }, "Could not update a plugin by itself"));
      if (!updated.length) return;
      pluginUpdates.last = undefined;
      app.log.info({ plugins: updated.map((entry) => `${entry.id}@${entry.version}`) }, "Updated plugins that ask for nothing new");
    }).catch((err: unknown) => app.log.warn({ err }, "Could not update the plugins"));
    await examples.load((message) => app.log.warn(message));
    // After the projects, so a saved message's conversation can be found. A damaged file must not stop OhMyGame opening.
    await scheduledMessages.load().catch((err) => app.log.warn({ err }, "Could not load scheduled messages"));
    pluginModelProvidersReady = syncPluginModelProviders()
      .catch((err: unknown) => app.log.warn({ err }, "Could not add the plugins' model providers"));
    void syncPluginAgents();
    // Slow indexing or connections must not hold the application's ready gate.
    void Promise.all([pluginServicesReady, pluginModelProvidersReady])
      .then(() => pluginServices.native.startPersistent(() => pluginServices.everyProject()))
      .catch((err: unknown) => app.log.warn({ err }, "Could not start app plugins"));
    // Folders in development may have changed while the app was closed.
    void pluginDevelopment.sync({ refresh: true }).catch((err: unknown) => app.log.warn({ err }, "Could not watch the plugins in development"));
  });

  // compat: since beta.5.12, remove from beta.7 and 2026-12-31 with the built-in vendor connections.
  // A vendor the person uses through its built-in connection moves to its official
  // plugin, which comes with the app: the plugin is turned on for every project, as
  // adding it from the market would, and the next launch's settings migration moves
  // the key and defaults to it. A plugin the person already turned on or off, or a
  // version the migration hasn't reviewed, is left as it is.
  async function moveVendorsToPlugins(): Promise<void> {
    if (pluginServices.safeMode) return;
    for (const [plugin, inUse] of Object.entries(vendorConnections)) {
      const versions = pluginServices.index.versions(plugin);
      if (!inUse() || versions.length !== 1 || !reviewedVendorPlugin(plugin, versions[0]!.version)) continue;
      if (pluginServices.grants.plugin(plugin)?.everyProject !== undefined) continue;
      try {
        await pluginServices.setEveryProject(plugin, true);
        app.log.info({ plugin }, "Turned on the vendor's plugin; its settings move to it at the next launch");
      } catch (err) {
        app.log.warn({ err, plugin }, "Could not turn on the vendor's plugin");
      }
    }
  }

  async function applyConversationModel(
    project: ProjectState,
    conversation: StoredConversation,
    selection: SetConversationModelRequest,
    authorize: () => Promise<void> = async () => {},
  ) {
    const accountProfiles = await conversations.accountProfiles(
      project,
      conversation,
    );
    const agentModel = isAgentRuntimeId(selection.provider)
      ? await agentRuntimes.model(
          selection.provider,
          selection.id,
          isAccountRuntimeId(selection.provider)
            ? (accountProfiles[selection.provider] ?? "system")
            : undefined,
        )
      : undefined;
    const model = agentModel
      ? undefined
      : await availableModel(selection.provider, selection.id);
    if (!model && !agentModel)
      throw Object.assign(new Error("Model is not available"), {
        statusCode: 400,
      });
    await authorize();
    const persist = () =>
      conversations.setModel(project, conversation, selection);
    // A session runs one agent: moving to or from a coding agent starts the next message in a new session.
    const current = agents.sessionRuntime(project.id, conversation.summary.id);
    if (agentModel || current)
      await agents.replaceSession(project.id, conversation.summary.id, persist);
    else
      await agents.setModel(project.id, conversation.summary.id, model!, persist);
    if (conversation.summary.messageCount > 0) {
      const itemId = randomUUID();
      events.publish(
        project.id,
        "conversation.model.changed",
        {
          item: {
            id: itemId,
            turnId: itemId,
            type: "modelChange",
            model: selection,
            name: agentModel?.name ?? model!.name,
          },
        },
        { conversationId: conversation.summary.id, turnId: itemId },
      );
    }
    if (agentModel) return nativeSettings(project, conversation, agentModel, accountProfiles);
    const levels = supportedReasoningLevels(model!);
    const stored = await conversations.reasoningLevel(project, conversation);
    const fallback = defaultReasoningLevel(
      project.workspacePath,
      piAgentDirectory,
    );
    return {
      ...(Object.values(accountProfiles).some((id) => id !== "system")
        ? { accountProfiles }
        : {}),
      model: selection,
      ...(levels.length
        ? { reasoningLevel: clampReasoningLevel(stored ?? fallback, levels) }
        : {}),
    } satisfies ConversationAgentSettings;
  }

  /** A coding agent model's settings as the conversation stored them. */
  async function nativeSettings(project: ProjectState, conversation: StoredConversation, model: AgentModel, accountProfiles: AccountProfileIds): Promise<ConversationAgentSettings> {
    const effort = nativeEffort(model, await conversations.nativeReasoningLevel(project, conversation, model));
    return {
      ...(Object.values(accountProfiles).some((id) => id !== "system") ? { accountProfiles } : {}),
      model: { provider: model.provider, id: model.id },
      ...(effort ? { nativeReasoningLevel: effort } : {}),
      ...await conversationFastMode(project, conversation, model),
    };
  }

  /** Fast mode as the conversation stored it for this model, while the model still offers it. */
  async function conversationFastMode(project: ProjectState, conversation: StoredConversation, model: AgentModel | undefined): Promise<{ fastMode?: true }> {
    return model?.fastMode && await conversations.nativeFastMode(project, conversation, model) ? { fastMode: true } : {};
  }

  /** Fast mode starts the agent's next session with it; the conversation and its native session carry on. */
  async function applyConversationFastMode(project: ProjectState, conversation: StoredConversation, enabled: boolean) {
    const modelRef = await conversations.model(project, conversation);
    const model = modelRef && isAgentRuntimeId(modelRef.provider)
      ? await agentRuntimes.model(modelRef.provider, modelRef.id, isAccountRuntimeId(modelRef.provider) ? await conversations.accountProfileId(project, conversation, modelRef.provider) : undefined)
      : undefined;
    if (!modelRef || !model?.fastMode)
      throw Object.assign(new Error("Fast mode is not available for this model"), { statusCode: 400 });
    await agents.replaceSession(project.id, conversation.summary.id, () =>
      conversations.setNativeFastMode(project, conversation, model, enabled));
    return model;
  }

  async function applyConversationReasoning(
    project: ProjectState,
    conversation: StoredConversation,
    levelInput: string,
    authorize: () => Promise<void> = async () => {},
    expected?: AgentModelRef,
  ) {
    const modelRef = await conversations.model(project, conversation);
    if (!modelRef)
      throw Object.assign(new Error("Select a model before changing reasoning"), {
        statusCode: 409,
      });
    if (
      expected &&
      (expected.provider !== modelRef.provider || expected.id !== modelRef.id)
    )
      throw new Error("Model changed; refresh the settings");
    if (isAgentRuntimeId(modelRef.provider)) {
      const model = await agentRuntimes.model(
        modelRef.provider,
        modelRef.id,
        isAccountRuntimeId(modelRef.provider)
          ? await conversations.accountProfileId(
              project,
              conversation,
              modelRef.provider,
            )
          : undefined,
      );
      if (!model?.nativeReasoningLevels?.includes(levelInput))
        throw Object.assign(
          new Error("Reasoning level is not available for this model"),
          { statusCode: 400 },
        );
      await authorize();
      await agents.replaceSession(project.id, conversation.summary.id, () =>
        conversations.setNativeReasoningLevel(
          project,
          conversation,
          model,
          levelInput,
        ),
      );
      return { level: levelInput };
    }
    const model = await availableModel(modelRef.provider, modelRef.id);
    const level = parseReasoningLevel(levelInput);
    if (!model || !level || !supportedReasoningLevels(model).includes(level))
      throw Object.assign(
        new Error("Reasoning level is not available for this model"),
        { statusCode: 400 },
      );
    await authorize();
    const active = await agents.setReasoningLevel(
      project.id,
      conversation.summary.id,
      level,
      () => {
        conversations.setReasoningLevel(project, conversation, level);
      },
    );
    return { level: active ?? level };
  }

  const conversationSettingChanges = new Set<string>();
  async function withConversationSettings<T>(project: ProjectState, conversation: StoredConversation, work: () => Promise<T>): Promise<T> {
    const key = `${project.id}:${conversation.summary.id}`;
    if (conversationSettingChanges.has(key)) throw new Error("Conversation settings are changing; try again");
    conversationSettingChanges.add(key);
    try { return await work(); } finally { conversationSettingChanges.delete(key); }
  }
  function changeConversationModel(project: ProjectState, conversation: StoredConversation, selection: SetConversationModelRequest, authorize?: () => Promise<void>) {
    return withConversationSettings(project, conversation, async () => {
      const settings = await applyConversationModel(project, conversation, selection, authorize);
      events.publish(project.id, "conversation.settings.changed", { settings }, { conversationId: conversation.summary.id });
      return settings;
    });
  }
  function changeConversationReasoning(project: ProjectState, conversation: StoredConversation, level: string, authorize?: () => Promise<void>, expected?: AgentModelRef) {
    return withConversationSettings(project, conversation, async () => {
      const result = await applyConversationReasoning(project, conversation, level, authorize, expected);
      const model = (await conversations.model(project, conversation))!;
      const accountProfiles = await conversations.accountProfiles(project, conversation);
      const settings: ConversationAgentSettings = { model, accountProfiles, ...(isAgentRuntimeId(model.provider) ? { nativeReasoningLevel: result.level, ...await conversationFastMode(project, conversation, agentRuntimes.cachedModel(model.provider, model.id, isAccountRuntimeId(model.provider) ? accountProfiles[model.provider] ?? "system" : undefined)) } : { reasoningLevel: parseReasoningLevel(result.level)! }) };
      events.publish(project.id, "conversation.settings.changed", { settings }, { conversationId: conversation.summary.id });
      return result;
    });
  }
  function changeConversationFastMode(project: ProjectState, conversation: StoredConversation, enabled: boolean) {
    return withConversationSettings(project, conversation, async () => {
      const model = await applyConversationFastMode(project, conversation, enabled);
      const settings = await nativeSettings(project, conversation, model, await conversations.accountProfiles(project, conversation));
      events.publish(project.id, "conversation.settings.changed", { settings }, { conversationId: conversation.summary.id });
      return settings;
    });
  }
  async function conversationPluginSettings(project: ProjectState, conversation: StoredConversation) {
    const profiles = await conversations.accountProfiles(project, conversation);
    // An unset conversation account means system, not the account default for new conversations.
    for (const id of ACCOUNT_RUNTIME_IDS) profiles[id] ??= "system";
    const runtime = await getModelRuntime();
    const loading = catalogRefresh.schedule(runtime);
    const available = resolveModels(runtime, (await runtime.getAvailable()).filter((model) => providerEnabled(model.provider))).filter((model) => providerModelSettings.isVisible(model));
    const native = await agentRuntimes.models(profiles);
    const models = [
      ...available.map((model) => ({ provider: model.provider, id: model.id, name: model.name, providerName: runtime.getProvider(model.provider)?.name ?? model.provider, levels: supportedReasoningLevels(model) as string[] })),
      ...native.models.map((model) => ({ provider: model.provider, id: model.id, name: model.name, providerName: model.providerName, levels: model.nativeReasoningLevels ?? [] })),
    ];
    const selected = await conversations.model(project, conversation);
    const nativeModel = selected && native.models.find((m) => m.provider === selected.provider && m.id === selected.id);
    const model = selected && available.find((m) => m.provider === selected.provider && m.id === selected.id);
    const level = nativeModel ? nativeEffort(nativeModel, await conversations.nativeReasoningLevel(project, conversation, nativeModel)) : model ? effectiveReasoningLevel(model, await conversations.reasoningLevel(project, conversation), defaultReasoningLevel(project.workspacePath, piAgentDirectory)) : undefined;
    return { models: models.slice(0, 500), ...(selected ? { model: selected } : {}), ...(level ? { level } : {}), busy: agents.isProjectBusy(project.id), loading: Boolean(loading.length || native.loading.length), truncated: models.length > 500 };
  }

  pluginServices.native.serveSessions(new PluginSessions({
    projects, conversations, agents, events,
    settings: conversationPluginSettings,
    changeModel: changeConversationModel,
    changeReasoning: changeConversationReasoning,
    prepare: async (project, conversation) => {
      const selected = await conversations.model(project, conversation);
      if (selected && !modelProviderEnabled(selected.provider)) throw new Error("The selected provider is disabled. Enable it in Settings to continue.");
      if (!selected && !agents.sessionRuntime(project.id, conversation.summary.id) && !await startConversationOnDefault(project, conversation)) throw new Error("Choose a model in OhMyGame first");
      if (project.pluginType) {
        const ready = await pluginServices.projectReady(project.workspacePath, project.pluginType.id, "en");
        if (!ready.ready) throw new Error(ready.message ?? "Finish setting up this project in its panel first");
      }
    },
    sent: (project, conversation, text) => {
      void projects.touch(project.id).catch((err: unknown) => app.log.warn({ err }, "Could not update plugin project activity"));
      const titled = conversations.setInitialTitle(project, conversation.summary.id, text);
      if (titled) publishConversationRenamed(titled);
    },
  }));

  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-allow-headers", "authorization, content-type, last-event-id, x-workspace-version, x-publish-access-token, x-plugin-panel");
      reply.header("access-control-expose-headers", "x-workspace-version");
      reply.header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      reply.header("vary", "Origin");
    }
    if (request.method === "OPTIONS") return reply.code(204).send();
    if (!options.accessToken) return;
    // A coding agent's tool calls carry their session's own token, never the app's; the route checks it.
    if (request.url === AGENT_RUNTIME_BRIDGE_PATH) return;
    // External agents carry the token published in endpoint.json; the route checks it.
    if (request.url === EXTERNAL_MCP_PATH) return;
    if (!matchesBearerToken(request.headers.authorization, options.accessToken)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  });

  app.get("/health", async () => ({ status: "ok" }));
  app.get<{ Querystring: { after?: string } }>("/agent-notices", async (request) => notices.read(Number(request.query.after ?? 0) || 0));

  // The plugin store: what is installed, the person's decisions, and signed releases.
  const storeReply = (reply: { code(status: number): { send(body: unknown): unknown } }, cause: unknown) =>
    reply.code(cause instanceof PluginReleaseError || cause instanceof PluginConfigurationError ? 400 : 409).send({ error: cause instanceof Error ? cause.message : String(cause) });
  // Bundled plugins are indexed where the app keeps them and come back when it starts, so they only turn off.
  const bundledPluginEntry = (root: string) => {
    if (!bundledPlugins) return false;
    const inside = path.relative(bundledPlugins, root);
    return !!inside && !inside.startsWith("..") && !path.isAbsolute(inside);
  };
  /** A plugin's Skills, by their path in the package. */
  const storeSkills = (entry: PluginIndexEntry) => entry.skills.map(({ name, description, path: file }) => ({ id: path.posix.normalize(file), name, description }));
  /** A plugin (`publisher/name`, its newest version) as the routes that read Skills need it. */
  const storeSkillOwner = async (id: string) => {
    if (!isPluginId(id)) return undefined;
    await pluginServices.ready();
    const entry = pluginServices.index.get(id);
    return entry && { plugin: { id, skills: storeSkills(entry) }, root: entry.root };
  };
  /** Only the copy the app installed: the same id indexed from anywhere else isn't what it brought along. */
  const preinstalledFields = (entry: PluginIndexEntry) => {
    const origin = preinstalledPlugins.origin(entry.id, entry.version, entry.digest);
    const inside = path.relative(pluginServices.packagesDirectory, entry.root);
    return origin && inside && !inside.startsWith("..") && !path.isAbsolute(inside) ? { preinstalled: true, origin } : {};
  };
  /**
   * The plugins the composer offers to mention, `plugin://name@publisher`.
   * With a project, those that suit it, each marked when it is off there;
   * mentioning one turns it on. Without one, as Home offers them, those that
   * don't add a project type (the type menu picks those), marked off unless
   * they are on in every project.
   */
  const mentionablePlugins = async (locale: string | undefined, project?: ProjectState): Promise<ConversationCapabilities["plugins"]> => {
    await pluginServices.ready();
    const resolved = project ? await pluginServices.resolve(project.workspacePath).catch(() => undefined) : undefined;
    const states = resolved?.ok ? resolved.plugins : [];
    const kind = project ? projectKindOf(project) : undefined;
    return [...new Set(pluginServices.index.entries().map((entry) => entry.id))].sort().flatMap((id) => {
      const entry = pluginServices.index.get(id);
      const grant = pluginServices.grants.plugin(id);
      if (!entry || pluginApiIssue(entry.manifest) || grant?.enabled === false) return [];
      const state = states.find((item) => item.id === id);
      if (kind ? !state?.providesType && !appWidePluginSuits(entry.manifest.appliesTo, kind) : entry.manifest.contributes?.projectTypes?.length) return [];
      const missing = missingGrants(capabilityGrants(entry.manifest), grant?.allowed ?? []);
      const on = project ? state?.status === "active" : pluginServices.onInEveryProject(id) && !missing.length;
      // A project offers what's on in it; Home also offers what a new project would turn on.
      if (project && !on) return [];
      const text = (value: string) => localizePluginString(entry, value, locale === "zh-CN" ? "zh-CN" : "en");
      const [publisher, name] = id.split("/") as [string, string];
      const { appliesTo, icon, categories, contributes } = entry.manifest;
      return [{
        id,
        name,
        roles: pluginRoles({ adds: manifestAdds(contributes), categories }),
        displayName: text(entry.manifest.displayName),
        description: text(entry.manifest.description),
        marketplaceId: publisher,
        marketplaceDisplayName: publisher === "ohmygame" ? "OhMyGame" : publisher,
        ...(icon ? { icon: { type: "asset" as const, path: icon }, iconRevision: entry.digest } : {}),
        ...(appliesTo ? { appliesTo, projectTypes: PROJECT_TYPE_IDS.filter((type) => pluginAppliesTo(appliesTo, type)) } : {}),
        ...(on ? {} : { off: true as const, ...(missing.length ? { asks: missing } : {}) }),
      }];
    });
  };
  /** The installed plugin a mention names. */
  const mentionEntry = ({ marketplaceId, name }: PluginMention) => {
    const id = `${marketplaceId}/${name}`;
    return isPluginId(id) ? pluginServices.index.get(id) : undefined;
  };
  /** A prompt's mentions, each once and each of a plugin that is on. The app shows a plugin's name in the person's language, so either stays, also with the publisher or ID the picker adds when another plugin shares it. */
  const validateMentions = async (mentions: readonly PluginMention[]): Promise<PluginMention[]> => {
    await pluginServices.ready();
    const validated: PluginMention[] = [];
    for (const mention of mentions) {
      const entry = mentionEntry(mention);
      if (!entry) throw new Error(`Plugin ${mention.displayName} is not installed`);
      if (pluginServices.grants.plugin(entry.id)?.enabled === false) throw new Error(`Plugin ${mention.displayName} is disabled`);
      const names = (["en", "zh-CN"] as const).map((locale) => localizePluginString(entry, entry.manifest.displayName, locale));
      if (!validated.some((other) => other.name === mention.name && other.marketplaceId === mention.marketplaceId)) {
        const labels = names.flatMap((name) => [name, `${name} (${mention.marketplaceId})`, `${name} (${entry.id})`]);
        validated.push({ name: mention.name, marketplaceId: mention.marketplaceId, displayName: labels.includes(mention.displayName) ? mention.displayName : names[0]! });
      }
    }
    return validated;
  };
  // Themes of the plugins the person has on, each from its newest version; Settings › Appearance offers them.
  app.get<{ Querystring: { locale?: string } }>("/plugin-themes", async (request): Promise<PluginTheme[]> => {
    await pluginServices.ready();
    const locale = request.query.locale === "zh-CN" ? "zh-CN" : "en";
    return [...new Set(pluginServices.index.entries().map((entry) => entry.id))].sort().flatMap((id) => {
      const entry = pluginServices.index.get(id);
      // Themes are the app's, so they follow the plugin's switch for every project.
      if (!entry || pluginApiIssue(entry.manifest) || pluginServices.grants.plugin(id)?.enabled === false || !pluginServices.onInEveryProject(id)) return [];
      return (entry.manifest.contributes?.themes ?? []).map((theme) => ({
        id: `${id}:${theme.id}`,
        plugin: id,
        title: localizePluginString(entry, theme.title, locale),
        ...(theme.dark ? { dark: theme.dark } : {}),
        ...(theme.light ? { light: theme.light } : {}),
      }));
    });
  });
  app.get<{ Querystring: { locale?: string } }>("/plugin-store/plugins", async (request): Promise<StorePlugin[]> => {
    await pluginServices.ready();
    const locale = request.query.locale === "zh-CN" ? "zh-CN" : "en";
    const runnable = await pluginServices.settingsPlugins();
    return Promise.all(pluginServices.index.entries().map(async (entry) => {
      const text = (value: string) => localizePluginString(entry, value, locale);
      const added = await pluginSources.origin(entry.id, entry.version);
      const settingsView = pluginSettingsView(entry.manifest, text);
      return {
        id: entry.id,
        version: entry.version,
        displayName: text(entry.manifest.displayName),
        description: text(entry.manifest.description),
        capabilities: capabilityGrants(entry.manifest),
        revision: entry.digest,
        grants: pluginServices.grants.plugin(entry.id) ?? null,
        bundled: bundledPluginEntry(entry.root),
        ...preinstalledFields(entry),
        ...(added ? { origin: added } : {}),
        ...(added?.type === "development" && pluginDevelopment.error(entry.id) ? { developmentError: pluginDevelopment.error(entry.id) } : {}),
        everyProject: pluginServices.onInEveryProject(entry.id),
        ...(pluginServices.native.quarantined(entry.id) ? { quarantined: true } : {}),
        ...(entry.manifest.categories ? { categories: entry.manifest.categories } : {}),
        ...(entry.manifest.keywords ? { keywords: entry.manifest.keywords.map(text) } : {}),
        ...(entry.manifest.beta ? { beta: true } : {}),
        // The digest changes with the package, which holds the icon.
        ...(entry.manifest.icon ? { icon: { type: "asset" as const, path: entry.manifest.icon }, iconRevision: entry.digest } : {}),
        ...(entry.manifest.longDescription ? { longDescription: text(entry.manifest.longDescription) } : {}),
        examples: (entry.manifest.examples ?? []).map(text),
        ...(entry.manifest.screenshots ? { screenshots: entry.manifest.screenshots.map((shot) => ({ ...(shot.caption ? { caption: text(shot.caption) } : {}) })) } : {}),
        ...(entry.manifest.appliesTo ? { appliesTo: entry.manifest.appliesTo } : {}),
        ...(entry.manifest.links?.homepage ? { homepage: entry.manifest.links.homepage } : {}),
        skills: storeSkills(entry),
        settings: Object.entries(entry.manifest.configuration ?? {}).map(([name, field]) => ({
          name,
          type: field.type,
          title: text(field.title),
          ...(field.description ? { description: text(field.description) } : {}),
          ...(field.required ? { required: true } : {}),
          ...(field.options ? { options: field.options } : {}),
        })),
        ...(settingsView ? { settingsView } : {}),
        ...(runnable.has(entry.id) && pluginServices.index.get(entry.id)?.version === entry.version ? { runnable: true as const } : {}),
        ...(entry.manifest.contributes?.mcpServers?.length ? { mcpServers: pluginServices.mcpServerViews(entry, text) } : {}),
        adds: pluginAdds(entry, text),
        ...(pluginAppOnly(entry.manifest) ? { appOnly: true as const } : {}),
      };
    }));
  });
  const pluginMarketSettings = new PluginMarketSettingsStore(dataDirectory, options.pluginIndexUrl || undefined);
  const pluginMarket = new PluginMarket({
    url: options.pluginIndexUrl,
    directory: path.dirname(pluginServices.packagesDirectory),
    ...(options.pluginSourceNetwork ? { fetch: options.pluginSourceNetwork.fetch } : {}),
    ...(options.pluginMarketKeys ? { keys: options.pluginMarketKeys } : {}),
  });
  const pluginSources = new PluginSources(pluginServices, path.join(path.dirname(pluginServices.packagesDirectory), "origins.json"), options.pluginSourceNetwork, pluginMarket);
  const pluginDevelopment = new PluginDevelopment(pluginServices, pluginSources, options.pluginDevelopmentSettleMs === undefined ? {} : { settleMs: options.pluginDevelopmentSettleMs });
  // Adding or uninstalling a plugin in development starts or stops watching its folder.
  pluginServices.onChange(() => void pluginDevelopment.sync().catch(() => undefined));
  // The last check, shared by the startup check and every Plugins page opened within a few minutes of it.
  const pluginUpdates = {
    last: undefined as { at: number; result: Promise<PluginSourceUpdate[]> } | undefined,
    check(): Promise<PluginSourceUpdate[]> {
      if (!this.last || Date.now() - this.last.at > PLUGIN_UPDATE_CHECK_REUSE_MS)
        this.last = { at: Date.now(), result: pluginSources.updates().catch(() => []) };
      return this.last.result;
    },
  };
  app.get("/plugin-store/updates", (): Promise<PluginSourceUpdate[]> => pluginUpdates.check());
  app.get("/plugin-store/status", (): { safeMode: boolean } => ({ safeMode: pluginServices.safeMode }));
  // A plugin provider's media models of a kind in Settings: listing the vendor's, and turning them on or off.
  const mediaModelsParams = { type: "object", required: ["providerId", "kind"], properties: { providerId: { type: "string", maxLength: 300 }, kind: { type: "string", enum: [...PLUGIN_MEDIA_KINDS] } } } as const;
  const mediaModelsReply = async <T>(reply: FastifyReply, run: () => Promise<T>) => {
    try {
      return await run();
    } catch (cause) {
      if (cause instanceof PluginMediaModelChoiceError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  };
  app.get<{ Params: { providerId: string; kind: PluginMediaKind } }>("/plugin-media-providers/:providerId/models/:kind", { schema: { params: mediaModelsParams } },
    (request, reply) => mediaModelsReply(reply, () => pluginMediaProviders.listModels(request.params.providerId, request.params.kind)));
  app.post<{ Params: { providerId: string; kind: PluginMediaKind } }>("/plugin-media-providers/:providerId/models/:kind/list", { schema: { params: mediaModelsParams } },
    (request, reply) => mediaModelsReply(reply, () => pluginMediaProviders.listModels(request.params.providerId, request.params.kind, true)));
  app.put<{ Params: { providerId: string; kind: PluginMediaKind }; Body: { ids: string[]; shown: boolean } }>("/plugin-media-providers/:providerId/models/:kind", {
    schema: { params: mediaModelsParams, body: { type: "object", required: ["ids", "shown"], additionalProperties: false, properties: {
      ids: { type: "array", minItems: 1, maxItems: 2000, items: { type: "string", minLength: 1, maxLength: 200 } },
      shown: { type: "boolean" },
    } } },
  }, (request, reply) => mediaModelsReply(reply, () => pluginMediaProviders.setModelsShown(request.params.providerId, request.params.kind, request.body.ids, request.body.shown)));
  const modelEditParams = { type: "object", required: ["providerId"], properties: { providerId: mediaModelsParams.properties.providerId } } as const;
  const modelEditRevision = { type: "string", pattern: "^[a-f0-9]{64}$" } as const;
  app.post<{ Params: { providerId: string }; Body: PluginSave3DModel }>("/plugin-media-providers/:providerId/models/3d/definitions", {
    schema: { params: modelEditParams, body: { type: "object", required: ["revision", "model"], additionalProperties: false, properties: {
      revision: modelEditRevision, templateId: { type: "string", minLength: 1, maxLength: 200 },
      model: { type: "object", required: ["id", "operations", "polycount"], maxProperties: 10 },
    } } },
  }, (request, reply) => mediaModelsReply(reply, () => pluginMediaProviders.saveModel3D(request.params.providerId, request.body)));
  app.delete<{ Params: { providerId: string; modelId: string }; Body: { revision: string; reset?: boolean } }>("/plugin-media-providers/:providerId/models/3d/definitions/:modelId", {
    schema: { params: { ...modelEditParams, required: ["providerId", "modelId"], properties: { ...modelEditParams.properties, modelId: { type: "string", minLength: 1, maxLength: 200 } } },
      body: { type: "object", required: ["revision"], additionalProperties: false, properties: { revision: modelEditRevision, reset: { type: "boolean" } } } },
  }, (request, reply) => mediaModelsReply(reply, () => pluginMediaProviders.removeModel3D(request.params.providerId, request.params.modelId, request.body.revision, request.body.reset)));
  app.get<{ Querystring: { locale?: string } }>("/plugin-starters", (request) => pluginServices.starters(request.query.locale === "zh-CN" ? "zh-CN" : "en"));
  const pluginSourceBody = {
    type: "object",
    required: ["type"],
    oneOf: [
      {
        required: ["id", "version"], additionalProperties: false,
        properties: { type: { const: "market" }, id: { type: "string", minLength: 3, maxLength: 300 }, version: { type: "string", minLength: 1, maxLength: 256 } },
      },
      {
        required: ["url"], additionalProperties: false,
        properties: { type: { const: "github" }, url: { type: "string", minLength: 1, maxLength: 500 }, commit: { type: "string", pattern: "^[0-9a-f]{40}$" } },
      },
      {
        required: ["path"], additionalProperties: false,
        properties: { type: { const: "directory" }, path: { type: "string", minLength: 1, maxLength: 4096 }, development: { const: true } },
      },
    ],
  } as const;
  const pluginDigest = { type: "string", pattern: "^[0-9a-f]{64}$" } as const;
  const pluginLocaleQuery = { type: "object", additionalProperties: false, properties: { locale: { type: "string", maxLength: 16 } } } as const;
  const sourceReply = (reply: FastifyReply, cause: unknown) => {
    if (cause instanceof PluginSourceError) return reply.code(cause.statusCode).send({ error: cause.message, ...(cause.code ? { code: cause.code } : {}) });
    throw cause;
  };
  app.addContentTypeParser("application/gzip", { parseAs: "buffer", bodyLimit: PLUGIN_ARCHIVE_MAX_BYTES }, (_request, body, done) => done(null, body));
  app.get<{ Querystring: { locale?: string } }>("/plugin-market", { schema: { querystring: pluginLocaleQuery } }, (request) => pluginMarket.listing(request.query.locale));
  app.get("/settings/plugin-market", () => pluginMarketSettings.settings());
  app.put<{ Body: { index: string; extra: string[]; download: PluginDownloadSource; proxy: string } }>("/settings/plugin-market", {
    schema: { body: { type: "object", required: ["index", "extra", "download", "proxy"], additionalProperties: false, properties: {
      index: { type: "string", maxLength: 500 },
      extra: { type: "array", maxItems: 20, items: { type: "string", maxLength: 500 } },
      download: { enum: [...PLUGIN_DOWNLOAD_SOURCES] },
      proxy: { type: "string", maxLength: 500 },
    } } },
  }, async (request, reply) => {
    try {
      const saved = await pluginMarketSettings.set(request.body);
      pluginMarket.setSources(pluginMarketSettings.sources());
      pluginMarket.setDownload(pluginMarketSettings.downloads());
      return saved;
    } catch (cause) {
      if (cause instanceof PluginMarketSettingsError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });
  app.get<{ Querystring: { path: string; role: "icon" | "screenshot"; source?: string } }>("/plugin-market/images", {
    schema: { querystring: { type: "object", required: ["path", "role"], additionalProperties: false, properties: {
      path: { type: "string", maxLength: 500 }, role: { enum: ["icon", "screenshot"] }, source: { type: "string", maxLength: 500 },
    } } },
  }, async (request, reply) => {
    const image = await pluginMarket.image(request.query.path, request.query.role, request.query.source).catch(() => undefined);
    if (!image) return reply.code(404).send({ error: "Image not found" });
    return reply
      .header("Cache-Control", "private, max-age=86400, immutable")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .type(image.mediaType)
      .send(image.bytes);
  });
  app.get<{ Params: { id: string } }>("/plugin-market/avatars/:id", {
    schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9]{1,12}$" } } } },
  }, async (request, reply) => {
    const image = await pluginMarket.avatar(request.params.id).catch(() => undefined);
    if (!image) return reply.code(404).send({ error: "Avatar not found" });
    return reply
      .header("Cache-Control", "private, max-age=86400")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .type(image.mediaType)
      .send(image.bytes);
  });
  app.post<{ Body: { source: PluginAddSource }; Querystring: { locale?: string } }>("/plugin-sources/inspect", {
    schema: { querystring: pluginLocaleQuery, body: { type: "object", required: ["source"], additionalProperties: false, properties: { source: pluginSourceBody } } },
  }, async (request, reply) => {
    try {
      return await pluginSources.inspect(request.body.source, request.query.locale);
    } catch (cause) {
      return sourceReply(reply, cause);
    }
  });
  app.post<{ Body: { source: PluginAddSource; digest: string }; Querystring: { locale?: string } }>("/plugin-sources/install", {
    schema: { querystring: pluginLocaleQuery, body: { type: "object", required: ["source", "digest"], additionalProperties: false, properties: { source: pluginSourceBody, digest: pluginDigest } } },
  }, async (request, reply) => {
    try {
      const { id, version } = await pluginSources.install(request.body.source, request.body.digest, request.query.locale);
      // What it updated from is out of date now.
      pluginUpdates.last = undefined;
      return await reply.code(201).send({ id, version });
    } catch (cause) {
      return sourceReply(reply, cause);
    }
  });
  app.post<{ Body: Buffer; Querystring: { locale?: string } }>("/plugin-sources/file/inspect", {
    bodyLimit: PLUGIN_ARCHIVE_MAX_BYTES,
    schema: { querystring: pluginLocaleQuery },
  }, async (request, reply) => {
    try {
      return await pluginSources.inspectFile(request.body, request.query.locale);
    } catch (cause) {
      return sourceReply(reply, cause);
    }
  });
  app.post<{ Body: Buffer; Querystring: { digest: string } }>("/plugin-sources/file/install", {
    bodyLimit: PLUGIN_ARCHIVE_MAX_BYTES,
    schema: { querystring: { type: "object", required: ["digest"], additionalProperties: false, properties: { digest: pluginDigest } } },
  }, async (request, reply) => {
    try {
      const { id, version } = await pluginSources.installFile(request.body, request.query.digest);
      return await reply.code(201).send({ id, version });
    } catch (cause) {
      return sourceReply(reply, cause);
    }
  });
  app.post<{ Body: { release: unknown } }>("/plugin-store/releases", {
    schema: { body: { type: "object", required: ["release"], additionalProperties: false, properties: { release: { type: "object" } } } },
  }, async (request, reply) => {
    try {
      const entry = await installRelease({
        release: request.body.release,
        keys: options.pluginReleaseKeys ?? {},
        services: pluginServices,
        directory: pluginServices.packagesDirectory,
        download: downloadRelease,
      });
      return { id: entry.id, version: entry.version, capabilities: capabilityGrants(entry.manifest) };
    } catch (cause) {
      return storeReply(reply, cause);
    }
  });
  app.put<{ Params: { publisher: string; name: string }; Body: { on: boolean } }>("/plugin-store/:publisher/:name/every-project", {
    schema: { body: { type: "object", required: ["on"], additionalProperties: false, properties: { on: { type: "boolean" } } } },
  }, async (request, reply) => {
    try {
      await pluginServices.setEveryProject(`${request.params.publisher}/${request.params.name}`, request.body.on);
      return reply.code(204).send();
    } catch (cause) {
      return storeReply(reply, cause);
    }
  });
  // Starts a plugin again after it stopped from crashing too often.
  app.post<{ Params: { publisher: string; name: string } }>("/plugin-store/:publisher/:name/restart", async (request, reply) => {
    try {
      await pluginServices.restart(`${request.params.publisher}/${request.params.name}`);
      return reply.code(204).send();
    } catch (cause) {
      return storeReply(reply, cause);
    }
  });
  // A plugin made in the Plugin Builder, copied out as a package to publish under the person's own publisher.
  app.post<{ Params: { publisher: string; name: string }; Body: { publisher: string; folder: string } }>("/plugin-store/:publisher/:name/export", {
    schema: { body: { type: "object", required: ["publisher", "folder"], additionalProperties: false, properties: { publisher: { type: "string", minLength: 1, maxLength: 100 }, folder: { type: "string", minLength: 1, maxLength: 4096 } } } },
  }, async (request, reply) => {
    await pluginServices.ready();
    const entry = pluginServices.index.get(`${request.params.publisher}/${request.params.name}`);
    if (!entry) return reply.code(404).send({ error: "Plugin not found" });
    try {
      return { folder: await exportPlugin(entry, request.body.publisher.trim(), request.body.folder) };
    } catch (cause) {
      if (cause instanceof PluginExportError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });
  // The GitHub account the Plugin Builder publishes with, signed in with GitHub's device flow.
  app.get("/github/account", () => github.view());
  app.post("/github/account/sign-in", async (_request, reply) => {
    try {
      return await github.signIn();
    } catch (cause) {
      if (cause instanceof GitHubError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });
  app.delete("/github/account", async (_request, reply) => {
    await github.signOut();
    return reply.code(204).send();
  });
  // A plugin made in the Plugin Builder, published as the signed-in account's on GitHub, where the market finds it.
  app.post<{ Params: { publisher: string; name: string } }>("/plugin-store/:publisher/:name/publish-github", async (request, reply) => {
    await pluginServices.ready();
    const entry = pluginServices.index.get(`${request.params.publisher}/${request.params.name}`);
    if (!entry) return reply.code(404).send({ error: "Plugin not found" });
    try {
      return await github.publish(entry);
    } catch (cause) {
      if (cause instanceof GitHubError || cause instanceof PluginExportError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });
  /** The names of the projects using each version of a plugin. */
  const projectsUsingPlugin = async (id: string): Promise<Record<string, string[]>> => {
    const using: Record<string, string[]> = {};
    for (const project of projects.list()) {
      const resolved = await pluginServices.resolve(project.workspacePath).catch(() => undefined);
      const state = resolved?.ok ? resolved.plugins.find((item) => item.id === id) : undefined;
      const version = state?.entry?.source === "project" ? undefined : state?.version;
      if (version) (using[version] ??= []).push(project.name);
    }
    for (const names of Object.values(using)) names.sort((a, b) => a.localeCompare(b));
    return using;
  };
  // What uninstalling a version removes, and the projects that use it, for the person to see first.
  app.get<{ Params: { publisher: string; name: string; version: string } }>("/plugin-store/:publisher/:name/:version/uninstall", async (request, reply): Promise<PluginUninstallPreview | undefined> => {
    await pluginServices.ready();
    const id = `${request.params.publisher}/${request.params.name}`;
    if (!pluginServices.index.get(id, request.params.version)) return reply.code(404).send({ error: `${id} ${request.params.version} is not installed` });
    const preview = await pluginServices.uninstallPreview(id, request.params.version);
    return { ...preview, projects: (await projectsUsingPlugin(id))[request.params.version] ?? [] };
  });
  // A plugin's log, redacted, and whether it is quarantined; a panel's uncaught errors are added from the app.
  app.get<{ Params: { publisher: string; name: string } }>("/plugin-store/:publisher/:name/log", async (request): Promise<PluginLogView> => {
    await pluginServices.ready();
    return pluginServices.log(`${request.params.publisher}/${request.params.name}`);
  });
  app.post<{ Params: { publisher: string; name: string }; Body: { text: string } }>("/plugin-store/:publisher/:name/log", {
    schema: { body: { type: "object", required: ["text"], additionalProperties: false, properties: { text: { type: "string", minLength: 1, maxLength: 4000 } } } },
  }, async (request, reply) => {
    await pluginServices.ready();
    const id = `${request.params.publisher}/${request.params.name}`;
    // A draft's pages log under its draft id, for its workspace's agent to read.
    const setupId = draftSetupId(id);
    // A draft broken since its page loaded still reports, which is when its agent most needs to know.
    const known = setupId ? await pluginSetup.hasWorkspace(setupId) : pluginServices.index.get(id);
    if (!known) return reply.code(404).send({ error: `${id} is not installed` });
    pluginServices.logs.add(id, { level: "error", source: "panel", text: request.body.text });
    return reply.code(204).send();
  });
  app.delete<{ Params: { publisher: string; name: string; version: string }; Querystring: { keepData?: string } }>("/plugin-store/:publisher/:name/:version", {
    schema: { querystring: { type: "object", additionalProperties: false, properties: { keepData: { type: "string", enum: ["true"] } } } },
  }, async (request, reply) => {
    await pluginServices.ready();
    const entry = pluginServices.index.get(`${request.params.publisher}/${request.params.name}`, request.params.version);
    if (entry && bundledPluginEntry(entry.root)) return reply.code(409).send({ error: "A plugin that ships with OhMyGame can only be turned off" });
    const id = `${request.params.publisher}/${request.params.name}`;
    // A version the person removed doesn't come back by itself, even the last one, which they may add an older one of again.
    // A file of them that can't be read already stops updates by themselves, so removing goes ahead.
    if (entry) await pluginSources.decline(id, request.params.version).catch((err: unknown) => {
      if (!(err instanceof DeclinedUnreadableError)) throw err;
      app.log.warn({ err, plugin: id }, "Could not record a removed plugin version");
    });
    await pluginServices.uninstall(id, request.params.version, {
      keepData: request.query.keepData === "true",
      beforeLast: async () => {
        // Record removal before deleting files, under the package mutation lock.
        // A receipt failure leaves the installed plugin intact and retryable.
        await preinstalledPlugins.markRemoved(id);
        if (request.query.keepData !== "true") await pluginToolApprovals.forget(id);
      },
    });
    return reply.code(204).send();
  });
  // The project's Plugins sheet: every plugin that suits the project, and any its file asks for, each on or off here.
  app.get<{ Params: { projectId: string }; Querystring: { locale?: string } }>("/projects/:projectId/plugins", async (request, reply): Promise<ProjectPluginsView | undefined> => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    await pluginServices.ready();
    const locale = request.query.locale === "zh-CN" ? "zh-CN" : "en";
    const resolved = await pluginServices.resolve(project.workspacePath).catch(() => undefined);
    const states = resolved?.ok ? resolved.plugins : [];
    const kind = projectKindOf(project);
    const owner = resolved?.ok && resolved.file ? projectTypePlugin(resolved.file.type) : undefined;
    const type = resolved?.ok ? resolved.file?.type : undefined;
    // An installed plugin is offered only if it works in this project.
    const offered = new Map<string, PluginIndexEntry>();
    for (const id of new Set(pluginServices.index.entries().map((entry) => entry.id))) {
      const entry = pluginServices.index.get(id)!;
      if (pluginServices.grants.plugin(id)?.enabled !== false && !pluginApiIssue(entry.manifest)
        && projectPluginSuits(entry, kind, type))
        offered.set(id, entry);
    }
    const ids = [...new Set([...states.map((state) => state.id), ...offered.keys()])]
      .sort((a, b) => a === owner ? -1 : b === owner ? 1 : a.localeCompare(b));
    // What only joins the app itself isn't a project's to carry.
    const copyable = (id: string) => { const installed = pluginServices.index.get(id); return Boolean(installed && !pluginAppOnly(installed.manifest)); };
    const plugins = ids.map((id): ProjectPluginItem => {
      const state = states.find((item) => item.id === id);
      const skills = state?.status === "active" && state.entry?.skills.length ? { skills: state.entry.skills.map(({ name }) => name) } : {};
      // The project's own copy stands in for the installed plugin, at its one version, with nothing to allow.
      if (state?.status === "off" || state?.status === "invalid" || state?.entry?.source === "project") {
        const entry = state.entry;
        return {
          id,
          displayName: entry ? localizePluginString(entry, entry.manifest.displayName, locale) : id,
          description: entry ? localizePluginString(entry, entry.manifest.description, locale) : "",
          version: state.version,
          copy: true,
          ...(state.status === "off" ? {} : { status: state.status }),
          ...(state.status === "off" || state.status === "invalid" ? {} : { used: state.version }),
          ...(state.issues ? { issues: state.issues } : {}),
          ...(entry?.manifest.contributes?.commands?.some((command) => command.slots?.some((slot) => slot.slot === "game.start")) ? { startsGame: true as const } : {}),
          providesType: state.providesType,
          everyProject: false,
          capabilities: entry ? capabilityGrants(entry.manifest) : [],
          consented: true,
          ...(copyable(id) ? { canCopy: true as const } : {}),
          ...skills,
        };
      }
      const entry = state?.entry ?? offered.get(id) ?? pluginServices.index.get(id);
      const requested = entry ? capabilityGrants(entry.manifest) : [];
      const grant = pluginServices.grants.plugin(id);
      return {
        id,
        displayName: entry ? localizePluginString(entry, entry.manifest.displayName, locale) : id,
        description: entry ? localizePluginString(entry, entry.manifest.description, locale) : "",
        version: entry?.version ?? state?.version ?? "",
        ...(state ? { used: state.version, status: state.status } : {}),
        ...(state?.detected ? { detected: true as const } : {}),
        ...(entry?.manifest.contributes?.commands?.some((command) => command.slots?.some((slot) => slot.slot === "game.start")) ? { startsGame: true as const } : {}),
        providesType: state?.providesType ?? false,
        everyProject: pluginServices.onInEveryProject(id),
        ...(copyable(id) ? { canCopy: true as const } : {}),
        capabilities: requested,
        consented: missingGrants(requested, grant?.allowed ?? []).length === 0,
        ...(entry?.manifest.icon ? { icon: { type: "asset" as const, path: entry.manifest.icon }, iconRevision: entry.digest } : {}),
        ...skills,
      };
    });
    return { plugins };
  });
  // Turns a plugin on or off in a project.
  app.put<{ Params: { projectId: string; publisher: string; name: string }; Body: { on: boolean } }>("/projects/:projectId/plugins/:publisher/:name", {
    schema: { body: { type: "object", required: ["on"], additionalProperties: false, properties: { on: { type: "boolean" } } } },
  }, async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    if (agents.isProjectBusy(project.id)) return reply.code(409).send({ error: "Wait for the agent to finish first" });
    try {
      await pluginServices.ready();
      // A project made before plugins could be per project gets its `ohmygame.json` now.
      const initialType = (CORE_PROJECT_TYPES as readonly string[]).includes(project.type) ? project.type : "general";
      await pluginServices.setProjectPlugin(project.workspacePath, `${request.params.publisher}/${request.params.name}`, request.body.on, {
        initialType,
      });
      // The change listener does this too; waiting here means the reply follows it.
      await syncPluginType(project);
      return reply.code(204).send();
    } catch (cause) {
      return storeReply(reply, cause);
    }
  });
  // Copies an installed plugin into the project, or puts the installed one back, each as one change Undo takes back.
  type ForkParams = { Params: { projectId: string; publisher: string; name: string } };
  const forkChange = async <T>(request: { params: ForkParams["Params"] }, reply: Parameters<typeof storeReply>[0], action: string, title: string,
    run: (folder: string, id: string) => Promise<T>) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const id = `${request.params.publisher}/${request.params.name}`;
    try {
      const { result } = await pluginWrites.run(project, { plugin: id, action, title }, () => run(project.workspacePath, id));
      return result === undefined ? reply.code(204).send(undefined) : result;
    } catch (cause) {
      return cause instanceof PluginChangeError || cause instanceof ProjectWriteError ? pluginChangeReply(reply, cause) : storeReply(reply, cause);
    }
  };
  app.post<ForkParams>("/projects/:projectId/plugins/:publisher/:name/fork", (request, reply) =>
    forkChange(request, reply, "fork", "Copy the plugin into the project", (folder, id) => pluginServices.forkPlugin(folder, id)));
  app.delete<ForkParams>("/projects/:projectId/plugins/:publisher/:name/fork", (request, reply) =>
    forkChange(request, reply, "fork:delete", "Delete the project's copy of the plugin", (folder, id) => pluginServices.deleteCopy(folder, id)));

  // Plugins' pages: served by their own server, which starts with the first panel shown.
  let pluginUi: Promise<PluginUiServer> | undefined;
  const pluginUiServer = () => {
    pluginUi ??= pluginServices.ready().then(() => startPluginUiServer({
      index: pluginServices.index,
      sdkDirectory: options.pluginUiDirectory ?? path.join(repositoryRoot, "packages", "plugin-ui"),
      frameAncestors: options.pluginFrameAncestors ?? options.allowedOrigins ?? [],
      ...(options.pluginUiPort ? { port: options.pluginUiPort } : {}),
      projectCopy: async (projectId, id) => {
        const project = projects.get(projectId);
        const entry = project && await pluginServices.projectPlugin(project.workspacePath, id).catch(() => undefined);
        return entry?.source === "project" ? { root: entry.root, manifest: entry.manifest } : undefined;
      },
      draftPackage: async (setupId) => {
        const runtime = await pluginSetup.draftRuntimeOf(setupId);
        return runtime && { root: runtime.entry.root, manifest: runtime.entry.manifest };
      },
    }));
    pluginUi.catch(() => (pluginUi = undefined));
    return pluginUi;
  };
  const pageStorage = new PluginPageStorage();
  const projectStorage = (project: ProjectState) => project.storagePath ?? path.dirname(project.workspacePath);
  /** A page a project shows; `root` is the folder its files requests reach, the project's own unless it says otherwise. */
  type PagePanel = Pick<ProjectPanel, "id" | "plugin" | "version" | "title" | "area" | "capabilities" | "commands"> & { root?: string };
  /**
   * Every page a project shows that may ask its host for something: its
   * plugins' panels then, in a Plugin Builder workspace, its draft's, whose
   * files are the workspace's playground.
   */
  const pagePanels = async (project: ProjectState, locale: "en" | "zh-CN" = "en"): Promise<PagePanel[]> => [
    ...await pluginServices.panels(project.workspacePath, locale),
    ...await draftPagePanels(project, locale),
  ];
  /** A draft's panels in its workspace; their pages run the draft's commands through its own route (`/plugins/setup-sessions/:id/page-commands`). */
  const draftPagePanels = async (project: ProjectState, locale: "en" | "zh-CN") => project.type === "plugin"
    ? (await pluginSetup.draftPanels(project.id, locale)).map(({ playground, ...panel }) => ({ ...panel, root: playground }))
    : [];
  /**
   * Where a page's project modules are, asked again as it imports them: only
   * while the project uses that plugin, at that version (a draft at any), with
   * its files to read, and the folders its manifest declares now.
   */
  const pageModules = (projectId: string, plugin: string, version: string | undefined) => async () => {
    const [publisher, name] = plugin.split("/") as [string, string];
    const found = await pagePluginFiles({ projectId, publisher, name }, "read");
    if (!found || (version !== undefined && found.version !== version)) return undefined;
    const manifest = version === undefined
      ? (await pluginSetup.draftRuntime(projectId, { fresh: true }))?.entry.manifest
      : (await pluginServices.projectPlugin(found.project.workspacePath, plugin).catch(() => undefined))?.manifest;
    const folders = ownedFolders(manifest?.ui?.projectModules);
    return folders.length ? { root: found.root, folders } : undefined;
  };
  const usageIndex = new UsageIndex(() => projects.list());
  // What a plugin page may read about its project, each behind its own capability.
  const pagePluginData = async (params: { projectId: string; publisher: string; name: string }, need: "project.history" | "project.usage" | "models" | "library" | "media") => {
    const project = projects.get(params.projectId);
    if (!project) return undefined;
    const id = `${params.publisher}/${params.name}`;
    const panel = (await pagePanels(project)).find((item) => item.plugin === id);
    return panel?.capabilities[need] ? project : undefined;
  };
  app.get<{ Params: { projectId: string; publisher: string; name: string }; Querystring: { limit?: string } }>("/projects/:projectId/plugin-data/:publisher/:name/history", async (request, reply) => {
    const project = await pagePluginData(request.params, "project.history");
    if (!project) return reply.code(403).send({ error: "This plugin can't read this project's history" });
    const limit = request.query.limit === undefined ? 20 : Number(request.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > PLUGIN_UI_HISTORY_MAX) return reply.code(400).send({ error: `limit is a whole number from 1 to ${PLUGIN_UI_HISTORY_MAX}` });
    return { turns: await projectHistory(project, conversations, limit) };
  });
  app.get<{ Params: { projectId: string; publisher: string; name: string } }>("/projects/:projectId/plugin-data/:publisher/:name/usage", async (request, reply) => {
    const project = await pagePluginData(request.params, "project.usage");
    if (!project) return reply.code(403).send({ error: "This plugin can't read this project's usage" });
    return { rows: projectUsage((await usageIndex.stats()).rows, project.id) };
  });
  app.get<{ Params: { projectId: string }; Querystring: { locale?: string } }>("/projects/:projectId/plugin-panels", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const locale = request.query.locale === "zh-CN" ? "zh-CN" : "en";
    const panels = await pluginServices.panels(project.workspacePath, locale);
    // Read again, not reused, so a changed draft gets a new address and its open preview loads it.
    const draft = project.type === "plugin" ? await pluginSetup.draftRuntime(project.id, { fresh: true }) : undefined;
    const drafts = draft ? entryPanels(draft.entry, locale, draft.plugin) : [];
    // An open project reads its panels: from then on its files are watched if a plugin wants to know.
    void syncFileWatch(project.workspacePath);
    if (!panels.length && !drafts.length) return [];
    const server = await pluginUiServer();
    // A page that imports the project's modules gets a token for them in its address (`ui.projectModules`).
    const modules = (plugin: string, version: string | undefined, declared: readonly string[] | undefined) => declared?.length
      ? `&modules=${server.modulesToken(`${project.id}\0${plugin}\0${version ?? ""}`, plugin, pageModules(project.id, plugin, version))}`
      : "";
    return [
      // The revision makes a changed page a new address, so an open panel loads it again.
      ...await Promise.all(panels.map(async (panel) => {
        // A plugin the project carries is served from the project, at its own address, and keeps its page's errors there.
        const entry = await pluginServices.projectPlugin(project.workspacePath, panel.plugin).catch(() => undefined);
        if (entry?.source === "project") {
          const url = server.copyPanelUrl(project.id, entry, panel.id);
          return { ...panel, copy: true as const, url: url && `${url}${modules(panel.plugin, panel.version, entry.manifest.ui?.projectModules)}` };
        }
        const url = server.panelUrl(panel.plugin, panel.version, panel.id);
        const declared = pluginServices.index.get(panel.plugin, panel.version)?.manifest.ui?.projectModules;
        return { ...panel, url: url && `${url}?revision=${panel.revision.slice(0, 16)}${modules(panel.plugin, panel.version, declared)}` };
      })),
      // A Plugin Builder draft's, as a live preview; it reloads whenever the draft changes.
      ...drafts.map((panel) => ({
        ...panel,
        draft: true,
        // Its page runs these as an installed plugin's page runs the project's: its code through the draft's own route.
        draftCommands: entryCommands(draft!.entry, locale, draft!.plugin),
        // Allowing its code changes the address too, so a page refused before loads again and can run it.
        url: ((url) => url && `${url}${modules(draft!.plugin, undefined, draft!.entry.manifest.ui?.projectModules)}`)(
          server.draftPanelUrl(draft!.setupId, draft!.entry.manifest, panel.id, `${panel.revision.slice(0, 16)}${draft!.runAllowed ? "-run" : ""}`),
        ),
      })),
    ];
  });
  // A plugin the project made for itself, `project/<name>`, made into a plugin for every project: a new Plugin Builder workspace starts from it.
  app.post<{ Params: { projectId: string; name: string } }>("/projects/:projectId/plugins/project/:name/builder", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const id = `${PROJECT_PUBLISHER}/${request.params.name}`;
    const entry = isPluginId(id) ? await pluginServices.projectPlugin(project.workspacePath, id).catch(() => undefined) : undefined;
    if (entry?.source !== "project") return reply.code(404).send({ error: "The project has no such plugin" });
    try {
      const { summary, prompt } = await pluginSetup.createFromProjectPlugin(entry);
      return reply.code(201).send({ ...summary, prompt });
    } catch (cause) {
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  // A page of a plugin the project carries keeps the errors it didn't catch in the project, where the agent reads them.
  app.post<{ Params: { projectId: string; publisher: string; name: string }; Body: { text: string } }>("/projects/:projectId/plugin-errors/:publisher/:name", {
    schema: { body: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", minLength: 1, maxLength: 4000 } } } },
  }, async (request, reply) => {
    const project = projects.get(request.params.projectId);
    const id = `${request.params.publisher}/${request.params.name}`;
    const entry = project && isPluginId(id) ? await pluginServices.projectPlugin(project.workspacePath, id).catch(() => undefined) : undefined;
    if (!project || entry?.source !== "project") return reply.code(404).send({ error: "The project carries no such plugin" });
    await recordProjectPluginError(project.workspacePath, id, request.body.text);
    return reply.code(204).send();
  });
  app.post<{ Params: { projectId: string; publisher: string; name: string }; Body: { url: string; method?: string; headers?: Record<string, string>; body?: string } }>("/projects/:projectId/plugin-net/:publisher/:name", {
    schema: { body: { type: "object", additionalProperties: false, required: ["url"], properties: {
      url: { type: "string", minLength: 1, maxLength: 2000 },
      method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] },
      headers: { type: "object", maxProperties: 30, additionalProperties: { type: "string", maxLength: 4000 } },
      body: { type: "string" },
    } } },
    bodyLimit: PLUGIN_UI_MESSAGE_MAX_BYTES + 4096,
  }, async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const id = `${request.params.publisher}/${request.params.name}`;
    const panel = (await pagePanels(project)).find((item) => item.plugin === id);
    if (!panel?.capabilities.net?.length) return reply.code(403).send({ error: "This page can't reach the network" });
    try {
      return await pluginPageFetch(panel.capabilities.net, request.body);
    } catch (cause) {
      if (cause instanceof PluginPageFetchError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });
  // Only a plugin the project uses, with a page, has storage there.
  const pagePlugin = async (projectId: string, publisher: string, name: string) => {
    const project = projects.get(projectId);
    if (!project) return undefined;
    const id = `${publisher}/${name}`;
    return (await pagePanels(project)).some((panel) => panel.plugin === id) ? { project, id } : undefined;
  };
  app.get<{ Params: { projectId: string; publisher: string; name: string; key: string } }>("/projects/:projectId/plugin-storage/:publisher/:name/:key", async (request, reply) => {
    const found = await pagePlugin(request.params.projectId, request.params.publisher, request.params.name);
    if (!found) return reply.code(404).send({ error: "No such plugin page in this project" });
    return { value: await pageStorage.get(found.project, found.id, request.params.key) };
  });
  app.put<{ Params: { projectId: string; publisher: string; name: string; key: string }; Body: { value: unknown } }>("/projects/:projectId/plugin-storage/:publisher/:name/:key", {
    schema: { params: { type: "object", properties: { key: { type: "string", pattern: "^[A-Za-z0-9._-]{1,100}$" } } }, body: { type: "object", required: ["value"] } },
    bodyLimit: PLUGIN_UI_STORAGE_MAX_BYTES + 1024,
  }, async (request, reply) => {
    const found = await pagePlugin(request.params.projectId, request.params.publisher, request.params.name);
    if (!found) return reply.code(404).send({ error: "No such plugin page in this project" });
    try {
      await pageStorage.set(found.project, found.id, request.params.key, request.body.value);
      return reply.code(204).send();
    } catch (cause) {
      if (cause instanceof PluginPageStorageError) return reply.code(400).send({ error: cause.message });
      throw cause;
    }
  });

  // The window's answers to a tool a plugin's panel page runs: that the page
  // has the call, its progress, then its result or why it failed.
  app.post<{ Params: { projectId: string; request: string }; Body: PageToolAnswer }>("/projects/:projectId/plugin-page-tools/:request", {
    // A result of up to a million characters, each up to three bytes as UTF-8.
    bodyLimit: 4 * 1024 * 1024,
    schema: {
      body: {
        oneOf: [
          { type: "object", additionalProperties: false, required: ["started"], properties: { started: { const: true } } },
          { type: "object", additionalProperties: false, required: ["declined"], properties: { declined: { type: "string", maxLength: 2000 } } },
          { type: "object", additionalProperties: false, required: ["progress"], properties: { progress: { type: "string", maxLength: 2000 } } },
          { type: "object", additionalProperties: false, required: ["result"], properties: { result: {} } },
          { type: "object", additionalProperties: false, required: ["error"], properties: { error: { type: "string", maxLength: 4000 } } },
        ],
      },
    },
  }, async (request, reply) => {
    if (!pageTools.answer(request.params.projectId, request.params.request, request.body))
      return reply.code(404).send({ error: "Nothing waits for this answer" });
    return reply.code(204).send();
  });

  // The window's answers to an agent's screenshot of a plugin panel: that it took the
  // request, then the image or why it has none; or why it can't take it.
  app.post<{ Params: { projectId: string; request: string }; Body: PanelScreenshotAnswer }>("/projects/:projectId/plugin-panel-captures/:request", {
    bodyLimit: 12 * 1024 * 1024,
    schema: {
      body: {
        oneOf: [
          { type: "object", additionalProperties: false, required: ["started"], properties: { started: { const: true } } },
          { type: "object", additionalProperties: false, required: ["declined"], properties: { declined: { type: "string", minLength: 1, maxLength: 1000 } } },
          { type: "object", additionalProperties: false, required: ["error"], properties: { error: { type: "string", minLength: 1, maxLength: 1000 } } },
          { type: "object", additionalProperties: false, required: ["image"], properties: { image: PANEL_CAPTURE_SCHEMA } },
        ],
      },
    },
  }, async (request, reply) => panelScreenshots.answer(request.params.projectId, request.params.request, request.body)
    ? reply.code(204).send()
    : reply.code(404).send({ error: "Nothing waits for this answer" }));

  // A plugin page's use of its project's files. The app's frame refuses a page
  // without `project.files`; this holds for anything else that reaches here.
  const pluginFileBase = "/projects/:projectId/plugin-files/:publisher/:name";
  type PluginFileParams = { projectId: string; publisher: string; name: string };
  const pagePluginFiles = async (params: PluginFileParams, need: "read" | "write") => {
    const project = projects.get(params.projectId);
    if (!project) return undefined;
    const id = `${params.publisher}/${params.name}`;
    const panel = (await pagePanels(project)).find((item) => item.plugin === id);
    const allowed = panel?.capabilities["project.files"];
    if (allowed !== "write" && allowed !== need) return undefined;
    // A folder of the project stands in for it only while it is one, never a link out of the project.
    if (panel!.root && !(await lstat(panel!.root).catch(() => undefined))?.isDirectory()) return undefined;
    // The folders it leaves in the project, which its page may change while an agent works (`pendingWrites`).
    const owned = panel!.root ? [] : ownedFolders((await pluginServices.projectPlugin(project.workspacePath, id).catch(() => undefined))?.manifest.projectFiles);
    return { project, id, version: panel!.version, root: panel!.root ?? project.workspacePath, owned };
  };
  // A page's writes to its own folders while the project is busy wait here, and land once it is idle.
  const pendingWrites = new PluginPendingWrites({
    projects: () => projects.list(),
    project: (id) => projects.get(id),
    busy: (project) => pluginWrites.busy(project),
    allowed: async (project, id) => {
      const [publisher, name] = id.split("/") as [string, string];
      const found = await pagePluginFiles({ projectId: project.id, publisher, name }, "write");
      return !!found && found.root === project.workspacePath;
    },
    run: async (project, plugin, title, apply) => { await pluginWrites.run(project, { plugin, action: "files:pending", title, inPlace: true }, apply); },
    write: async (project, file, contents) => { await writePluginFile(project.workspacePath, file, contents); },
    remove: (project, file) => deletePluginFile(project.workspacePath, file),
    warn: (err, message) => app.log.warn({ err }, message),
  });
  const pluginFileReply = (reply: { code(status: number): { send(body: unknown): unknown } }, cause: unknown) => {
    if (cause instanceof PluginFileError || cause instanceof ProjectAssetError) return reply.code(cause.statusCode).send({ error: cause.message });
    if (cause instanceof WorkspaceError) return reply.code(cause.code === "ENOENT" ? 404 : 400).send({ error: cause.message });
    if (cause instanceof PluginChangeError) return reply.code(cause.statusCode).send({ error: cause.message });
    // What the file system refuses is the page's to hear about, not the daemon's failure.
    // Its message names paths on this computer, which a page has no business knowing.
    const { code, syscall } = cause as NodeJS.ErrnoException;
    if (code && syscall) {
      const status = ({ EACCES: 403, EPERM: 403, ENOENT: 404, EEXIST: 409, ENOTEMPTY: 409 } as Record<string, number>)[code] ?? 400;
      return reply.code(status).send({ error: status === 403 ? "This file or folder can't be read or changed" : `The file system refused this (${code})` });
    }
    throw cause;
  };
  const NO_PLUGIN_FILES = { error: "This plugin has no such access to this project's files" };
  app.get<{ Params: PluginFileParams; Querystring: { path?: string; recursive?: string } }>(pluginFileBase, async (request, reply) => {
    const found = await pagePluginFiles(request.params, "read");
    if (!found) return reply.code(403).send(NO_PLUGIN_FILES);
    const options = { folder: request.query.path, recursive: request.query.recursive === "true" };
    try {
      if (!pendingWrites.has(found.project, found.id)) return await listPluginFiles(found.root, options);
      // A folder that so far only waits to be written is there for the page.
      let missing: unknown;
      const listed = await listPluginFiles(found.root, options).catch((cause) => {
        if (!(cause instanceof WorkspaceError && cause.code === "ENOENT")) throw cause;
        missing = cause;
        return { entries: [], truncated: false };
      });
      const merged = pendingWrites.list(found.project, found.id, listed, options);
      if (missing && !merged.entries.length) throw missing;
      return merged;
    } catch (cause) {
      return pluginFileReply(reply, cause);
    }
  });
  app.get<{ Params: PluginFileParams; Querystring: { path?: string } }>(`${pluginFileBase}/content`, async (request, reply) => {
    const found = await pagePluginFiles(request.params, "read");
    if (!found) return reply.code(403).send(NO_PLUGIN_FILES);
    if (!request.query.path) return reply.code(400).send({ error: "File path is required" });
    try {
      const waiting = await pendingWrites.read(found.project, found.id, request.query.path);
      if (waiting === "deleted") throw new WorkspaceError("File not found", "ENOENT");
      const file = waiting ?? await openPluginFile(found.root, request.query.path);
      return reply
        .type(file.contentType)
        .header("content-length", file.size)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .send(file.stream());
    } catch (cause) {
      return pluginFileReply(reply, cause);
    }
  });
  /** Runs a page's change to the project's files as one change the person can undo. */
  const changePluginFiles = async <T>(
    { params, headers }: { params: PluginFileParams; headers: Record<string, string | string[] | undefined> },
    reply: { code(status: number): { send(body: unknown): unknown } },
    title: string,
    action: string,
    /** `snapshotRoot` is set when the page's files are a folder of the project, which snapshots hold whole. */
    operation: (root: string, snapshotRoot?: string) => Promise<T>,
    /** The paths it changes, and how it waits while the project is busy. */
    changes?: { paths: string[]; stage: (project: ProjectState, plugin: string) => Promise<T> },
  ) => {
    const found = await pagePluginFiles(params, "write");
    if (!found) return reply.code(403).send(NO_PLUGIN_FILES);
    try {
      // While one of its tools runs, the panel's changes are the caller's, as a
      // native tool's are: the agent's turn, an outside agent's change or a
      // command's, which holds the workspace and records them. The window
      // names the panel a change comes from.
      const panel = headers["x-plugin-panel"];
      if (typeof panel === "string" && pageTools.running(found.project.id, found.id, panel)) {
        // What the plugin left waiting comes first, in the same change, so it never lands on top of this later.
        await pendingWrites.land(found.project, found.id);
        return { value: await operation(found.root, found.root === found.project.workspacePath ? undefined : found.project.workspacePath) };
      }
      // While an agent works, a change to the plugin's own folders waits until it's done.
      if (changes?.stage && found.owned.length && pluginWrites.busy(found.project) && changes.paths.map(writablePath).every((file) => isOwned(file, found.owned))) {
        try {
          return { value: await changes.stage(found.project, found.id) };
        } catch (cause) {
          // The agent finished meanwhile, so it's made now, after what waited.
          if (!(cause instanceof ProjectIdle)) throw cause;
        }
      }
      // What waits lands first, so this comes after it.
      await pendingWrites.flush(found.project, found.id);
      // In place, as an agent's edit is: the page follows its own files, so the
      // workspace isn't reloaded under it, which would close the page mid-save.
      const { result } = await pluginWrites.run(found.project, { plugin: found.id, action: `files:${action}`, title, inPlace: true }, () => operation(found.root, found.root === found.project.workspacePath ? undefined : found.project.workspacePath));
      return { value: result };
    } catch (cause) {
      return pluginFileReply(reply, cause);
    }
  };
  app.put<{ Params: PluginFileParams; Querystring: { path?: string }; Body: Buffer | undefined }>(`${pluginFileBase}/content`, { bodyLimit: PLUGIN_FILE_MAX_BYTES }, async (request, reply) => {
    const { path: filePath } = request.query;
    if (!filePath) return reply.code(400).send({ error: "File path is required" });
    const contents = request.body ?? Buffer.alloc(0);
    if (!Buffer.isBuffer(contents)) return reply.code(415).send({ error: "Send the file as application/octet-stream" });
    return changePluginFiles(request, reply, `Write ${filePath}`, "write", (root, snapshot) => writePluginFile(root, filePath, contents, snapshot), {
      paths: [filePath],
      stage: (project, plugin) => pendingWrites.stageWrite(project, plugin, filePath, contents),
    });
  });
  app.post<{ Params: PluginFileParams; Body: { path: string } }>(`${pluginFileBase}/folder`, {
    schema: { body: { type: "object", additionalProperties: false, required: ["path"], properties: { path: { type: "string", minLength: 1, maxLength: 1000 } } } },
  }, async (request, reply) =>
    changePluginFiles(request, reply, `Create ${request.body.path}`, "create-folder", (root, snapshot) => createPluginFolder(root, request.body.path, snapshot)));
  app.post<{ Params: PluginFileParams; Body: { from: string; to: string } }>(`${pluginFileBase}/move`, {
    schema: { body: { type: "object", additionalProperties: false, required: ["from", "to"], properties: { from: { type: "string", minLength: 1, maxLength: 1000 }, to: { type: "string", minLength: 1, maxLength: 1000 } } } },
  }, async (request, reply) =>
    changePluginFiles(request, reply, `Move ${request.body.from} to ${request.body.to}`, "move", (root, snapshot) => movePluginFile(root, request.body.from, request.body.to, snapshot)));
  app.delete<{ Params: PluginFileParams; Querystring: { path?: string } }>(pluginFileBase, async (request, reply) => {
    const { path: filePath } = request.query;
    if (!filePath) return reply.code(400).send({ error: "File path is required" });
    return changePluginFiles(request, reply, `Delete ${filePath}`, "delete", async (root, snapshot) => { await deletePluginFile(root, filePath, snapshot); return null; }, {
      paths: [filePath],
      stage: async (project, plugin) => { await pendingWrites.stageDelete(project, plugin, filePath); return null; },
    });
  });

  // Plugins asking the person's language models (`capabilities.models`), from a page or native code.
  const pluginModels = new PluginModels({
    models: textModels,
    log: (plugin, text) => pluginServices.logs.add(plugin, { level: "info", source: "host", text }),
  });
  pluginServices.native.serveModels(async (plugin, folder, request, signal) => {
    const project = folder ? await projectForHostFolder(folder) : undefined;
    if (request.operation === "list") return pluginModels.list(project?.workspacePath);
    const read = readPluginModelRequest(request.request);
    if (!read.ok) throw new Error(read.error);
    return pluginModels.complete(plugin, project?.workspacePath, read.request, signal);
  });
  const pagePluginModels = async (params: PluginFileParams) => {
    const project = await pagePluginData(params, "models");
    return project ? { project, id: `${params.publisher}/${params.name}` } : undefined;
  };
  const NO_PLUGIN_MODELS = { error: "This plugin can't use the person's AI models" };
  app.get<{ Params: PluginFileParams }>("/projects/:projectId/plugin-models/:publisher/:name", async (request, reply) => {
    const found = await pagePluginModels(request.params);
    if (!found) return reply.code(403).send(NO_PLUGIN_MODELS);
    return { models: await pluginModels.list(found.project.workspacePath) };
  });
  // A file a page made, into the project's media (`assets.add`).
  // The person sees each one come. Whether the plugin may, and isn't adding too much, is
  // checked before its file is read, which may be 200 MB.
  const libraryAdds = new PluginLimits({ concurrent: 2, perMinute: PLUGIN_LIBRARY_ADDS_PER_MINUTE });
  const libraryAdding = new WeakMap<FastifyRequest, (options?: { uncount?: boolean }) => void>();
  app.post<{ Params: PluginFileParams; Querystring: { name: string; prompt?: string }; Body: Buffer }>("/projects/:projectId/plugin-library/:publisher/:name", {
    schema: { querystring: { type: "object", additionalProperties: false, required: ["name"], properties: {
      name: { type: "string", minLength: 1, maxLength: 200 },
      prompt: { type: "string", maxLength: PLUGIN_UI_LIBRARY_PROMPT_MAX },
    } } },
    onRequest: async (request, reply) => {
      const params = request.params as PluginFileParams;
      // A Plugin Builder draft is tried out in its workspace; the person's projects aren't part of that.
      if (params.publisher === DRAFT_PLUGIN_PUBLISHER) return reply.code(403).send({ error: "A Plugin Builder preview doesn't add to the project's assets. Try it once the plugin is installed." });
      if (!await pagePluginData(params, "library")) return reply.code(403).send({ error: "This plugin can't add to the project's assets" });
      const taken = libraryAdds.take(`${params.publisher}/${params.name}`);
      if (!taken.ok) return reply.code(429).send({ error: taken.reached === "concurrent"
        ? "A plugin adds at most 2 files at once. Wait for one to finish."
        : `A plugin adds at most ${PLUGIN_LIBRARY_ADDS_PER_MINUTE} files a minute. Wait a moment.` });
      libraryAdding.set(request, taken.release);
    },
    // Only what was added counts toward the minute.
    onResponse: async (request, reply) => libraryAdding.get(request)?.({ uncount: reply.statusCode !== 201 }),
    onRequestAbort: async (request) => libraryAdding.get(request)?.({ uncount: true }),
  }, async (request, reply) => {
    const contents = request.body;
    if (!Buffer.isBuffer(contents) || !contents.length) return reply.code(400).send({ error: "The file is empty" });
    const file = readMediaFile(request.query.name, contents);
    if (!file.ok) return reply.code(400).send({ error: file.error });
    // The app serves project media as its own; an SVG can hold a script.
    if (file.contentType === "image/svg+xml") return reply.code(400).send({ error: "Pages add images as PNG, JPEG or WebP, not SVG, which can hold a script" });
    try {
      const prompt = request.query.prompt?.trim();
      const projectPath = await projects.addMedia(request.params.projectId, file.name, { bytes: contents }, { origin: "generated", ...(prompt ? { prompt } : {}) });
      return reply.code(201).send({ path: projectPath, name: path.basename(projectPath), mediaType: workspaceMediaInfo(projectPath)!.mediaType });
    } catch (cause) {
      if (cause instanceof ProjectAssetError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });
  app.post<{ Params: PluginFileParams; Body: unknown }>("/projects/:projectId/plugin-models/:publisher/:name/complete", {
    bodyLimit: PLUGIN_MODEL_LIMITS.images * PLUGIN_MODEL_LIMITS.imageChars + 2 * PLUGIN_MODEL_LIMITS.textChars * 4 + 64 * 1024,
  }, async (request, reply) => {
    const found = await pagePluginModels(request.params);
    if (!found) return reply.code(403).send(NO_PLUGIN_MODELS);
    const read = readPluginModelRequest(request.body);
    if (!read.ok) return reply.code(400).send({ error: read.error });
    // The page gave up, or the window closed it.
    const controller = new AbortController();
    reply.raw.on("close", () => { if (!reply.raw.writableFinished) controller.abort(); });
    try {
      return await pluginModels.complete(found.id, found.project.workspacePath, read.request, controller.signal);
    } catch (cause) {
      if (cause instanceof PluginModelError) return reply.code(cause.statusCode).send({ error: cause.message });
      return reply.code(502).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  // Pages making images and audio with the person's models (`capabilities.media`).
  const pluginGeneration = new PluginGeneration({
    tools,
    models: (projectId, media, kind, signal) => mediaModelsFor(projectId).list(media, kind, signal),
    log: (plugin, text) => pluginServices.logs.add(plugin, { level: "info", source: "host", text }),
  });
  const NO_PLUGIN_MEDIA = { error: "This plugin can't use the person's image and audio models" };
  app.get<{ Params: PluginFileParams; Querystring: { media: "image" | "audio"; kind?: AudioKind } }>("/projects/:projectId/plugin-media/:publisher/:name", {
    schema: { querystring: { type: "object", additionalProperties: false, required: ["media"], properties: {
      media: { enum: ["image", "audio"] },
      kind: { enum: [...AUDIO_KINDS] },
    } } },
  }, async (request, reply) => {
    const project = await pagePluginData(request.params, "media");
    if (!project) return reply.code(403).send(NO_PLUGIN_MEDIA);
    return pluginGeneration.models(project.id, request.query.media, request.query.media === "audio" ? request.query.kind : undefined);
  });
  app.post<{ Params: PluginFileParams; Body: unknown }>("/projects/:projectId/plugin-media/:publisher/:name/generate", {
    bodyLimit: IMAGE_MAX_REFERENCE_IMAGES * PLUGIN_GENERATION_LIMITS.imageChars + AUDIO_PROMPT_MAX_LENGTH * 4 + 64 * 1024,
  }, async (request, reply) => {
    // The person agreed to what a plugin may spend when they installed it; a draft they haven't.
    if (request.params.publisher === DRAFT_PLUGIN_PUBLISHER) return reply.code(403).send({ error: "A Plugin Builder preview doesn't make images or audio. Try it once the plugin is installed." });
    const project = await pagePluginData(request.params, "media");
    if (!project) return reply.code(403).send(NO_PLUGIN_MEDIA);
    const read = readPluginGenerationRequest(request.body);
    if (!read.ok) return reply.code(400).send({ error: read.error });
    const id = `${request.params.publisher}/${request.params.name}`;
    // The page gave up, or the window closed it, even while it was checked above: nothing is spent then.
    const controller = new AbortController();
    reply.raw.on("close", () => { if (!reply.raw.writableFinished) controller.abort(); });
    if (reply.raw.destroyed || request.raw.destroyed) controller.abort();
    try {
      return await pluginGeneration.generate(id, project.id, read.request, controller.signal);
    } catch (cause) {
      if (cause instanceof PluginGenerationError) return reply.code(cause.statusCode).send({ error: cause.message });
      return reply.code(502).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  // A panel's assistant (`host.assistant`): the person's model in a loop with the
  // plugin's own tools, its conversation kept for each panel of the project.
  const pluginAssistant = new PluginAssistant({ directory: path.join(dataDirectory, "plugin-assistant"), models: pluginModels });
  const NO_PLUGIN_ASSISTANT = { error: "This panel can't use the person's AI models" };
  /** An installed plugin's panel with `models`, in a project that uses it, its own project plugins' too; a draft's preview has none. */
  const pageAssistant = async (params: PluginFileParams, panel: unknown) => {
    const project = projects.get(params.projectId);
    if (!project || typeof panel !== "string") return undefined;
    const id = `${params.publisher}/${params.name}`;
    const entry = await pluginServices.projectPlugin(project.workspacePath, id);
    if (!entry?.manifest.capabilities?.models || !entry.manifest.contributes?.panels?.some((item) => item.id === panel)) return undefined;
    return { project, entry, panel };
  };
  const pluginAssistantStatus = (cause: unknown) =>
    cause instanceof PluginModelError || cause instanceof PluginAssistantError ? cause.statusCode : 502;
  app.post<{ Params: PluginFileParams; Body: unknown }>("/projects/:projectId/plugin-assistant/:publisher/:name", {
    bodyLimit: PLUGIN_MODEL_LIMITS.images * PLUGIN_MODEL_LIMITS.imageChars + 2 * PLUGIN_MODEL_LIMITS.textChars * 4 + 64 * 1024,
  }, async (request, reply) => {
    const { panel, ...body } = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
    const found = await pageAssistant(request.params, panel);
    if (!found) return reply.code(403).send(NO_PLUGIN_ASSISTANT);
    const read = readPluginAssistantRequest(body);
    if (!read.ok) return reply.code(400).send({ error: read.error });
    const { project, entry } = found;
    const tools = pluginServices.entryTools(entry, project.workspacePath, { localNames: true }).map((tool): PluginAssistantTool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      // Like a command, a tool's edit can be undone, and is refused while the project agent is busy.
      run: async (input, signal) => {
        const { result } = await pluginWrites.run(project, { plugin: entry.id, action: `assistant:${tool.name}`, title: tool.label ?? tool.name },
          () => tool.execute(randomUUID(), input as never, signal, undefined, undefined as never));
        return result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
      },
    }));
    // The page gave up, or the window closed it.
    const controller = new AbortController();
    reply.raw.on("close", () => { if (!reply.raw.writableFinished) controller.abort(); });
    // One JSON line for each event as it comes, then the result or why it failed.
    const stream = new PassThrough();
    const line = (value: unknown) => void stream.write(`${JSON.stringify(value)}\n`);
    void pluginAssistant.run({
      projectId: project.id, workspacePath: project.workspacePath, plugin: entry.id, panel: found.panel,
      request: read.request, tools, onEvent: (event) => line({ event }), signal: controller.signal,
    }).then(
      (result) => line({ result }),
      (cause: unknown) => line({ error: cause instanceof Error ? cause.message : String(cause), status: pluginAssistantStatus(cause) }),
    ).finally(() => stream.end());
    return reply.type("application/x-ndjson").header("cache-control", "no-store").send(stream);
  });
  app.get<{ Params: PluginFileParams; Querystring: { panel?: string } }>("/projects/:projectId/plugin-assistant/:publisher/:name", async (request, reply) => {
    const found = await pageAssistant(request.params, request.query.panel);
    if (!found) return reply.code(403).send(NO_PLUGIN_ASSISTANT);
    try {
      return { entries: await pluginAssistant.history(found.project.id, found.entry.id, found.panel) };
    } catch (cause) {
      return reply.code(pluginAssistantStatus(cause)).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  app.delete<{ Params: PluginFileParams; Querystring: { panel?: string } }>("/projects/:projectId/plugin-assistant/:publisher/:name", async (request, reply) => {
    const found = await pageAssistant(request.params, request.query.panel);
    if (!found) return reply.code(403).send(NO_PLUGIN_ASSISTANT);
    try {
      await pluginAssistant.clear(found.project.id, found.entry.id, found.panel);
      return reply.code(204).send();
    } catch (cause) {
      return reply.code(pluginAssistantStatus(cause)).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  // Plugin commands, and the history of what plugins changed outside a turn.
  const pluginChangeReply = (reply: { code(status: number): { send(body: unknown): unknown } }, cause: unknown) => {
    if (cause instanceof PluginChangeError || cause instanceof ProjectWriteError || cause instanceof PluginToolSchemaError || cause instanceof PluginCommandInputError || cause instanceof PageToolError) return reply.code(cause.statusCode).send({ error: cause.message });
    if (cause instanceof ExtensionHostError) return reply.code(cause.code === "unavailable" ? 409 : 503).send({ error: cause.message, code: cause.code });
    if (cause instanceof PublishError) return reply.code(cause.statusCode).send({ error: cause.message });
    throw cause;
  };
  app.post<{ Params: { projectId: string }; Body: { command: string; input?: unknown } }>("/projects/:projectId/plugin-commands", {
    schema: { body: { type: "object", additionalProperties: false, required: ["command"], properties: { command: { type: "string", minLength: 3, maxLength: 512 }, input: {} } } },
  }, async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try {
      const found = await pluginServices.projectCommand(project.workspacePath, request.body.command);
      if (!found) return reply.code(409).send({ error: `${request.body.command} isn't a command of a plugin this project uses` });
      const { entry, command } = found;
      // Prompts, links, panels and settings run in the app; these run plugin code.
      if (!("native" in command.run) && !("tool" in command.run)) return reply.code(400).send({ error: "This command runs in the app" });
      const withBuild = "native" in command.run && command.run.build === "web";
      if (withBuild) {
        // The same build, under the same rules, as Export web build.
        assertBuildable(project);
        if (agents.isProjectBusy(project.id)) return reply.code(409).send({ error: "Wait for the agent to finish before building" });
      }
      const call = (build?: { folder: string }) => pluginServices.runCommand(entry, command, {
        folder: project.workspacePath,
        input: request.body.input,
        ...(build ? { build } : {}),
        // Progress reaches the plugin's page; a link the person needs, such as a sign-in page, reaches the app too.
        onProgress: (message, url) => events.publish(project.id, "plugin.command.progress", { command: request.body.command, message, ...(url ? { url } : {}) }),
      });
      // A command that never changes files, such as a status check, also runs during a turn and keeps no Undo.
      const readOnly = "native" in command.run && command.run.changesFiles === false;
      const run = withBuild ? async () => {
        if (publishing.has(project.id)) throw new PublishError("Project is already being published");
        if (building.has(project.id)) throw new PublishError("The web build is already being exported");
        building.add(project.id);
        let folder: string | undefined;
        try {
          try {
            folder = await mkdtemp(path.join(tmpdir(), "ohmygame-plugin-build-"));
            // Other commands hold the workspace already; this one holds it as Export web build does, so no turn writes into the build.
            const leave = readOnly ? (await agents.turnsClosed(project.id), await projectWrites.enter(project.id, true)) : undefined;
            try {
              if (readOnly && agents.isProjectBusy(project.id)) throw new PublishError("Wait for the agent to finish before building");
              if (readOnly && await checkpoints.unfinished(project)) throw new PublishError("Recover the interrupted file restore before building");
              await artifacts.buildFolder(project, folder);
            } finally {
              leave?.();
            }
          } finally {
            // Only making the build excludes other builds; the plugin may upload for minutes from its own copy.
            building.delete(project.id);
          }
          return await call({ folder });
        } finally {
          if (folder) await rm(folder, { recursive: true, force: true });
        }
      } : () => call();
      if (readOnly) return { result: (await run()) ?? null };
      const { result, change } = await pluginWrites.run(project, { plugin: entry.id, action: `command:${command.id}`, title: localizePluginString(entry, command.title, "en") }, run);
      return { result: result ?? null, ...(change ? { change } : {}) };
    } catch (cause) {
      return pluginChangeReply(reply, cause);
    }
  });
  app.get<{ Params: { projectId: string }; Querystring: { locale?: string } }>("/projects/:projectId/plugin-preview", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return pluginServices.preview(project.workspacePath, request.query.locale === "zh-CN" ? "zh-CN" : "en");
  });
  app.get<{ Params: { projectId: string }; Querystring: { locale?: string } }>("/projects/:projectId/plugin-commands", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return pluginServices.commands(project.workspacePath, request.query.locale === "zh-CN" ? "zh-CN" : "en");
  });
  app.get<{ Params: { projectId: string }; Querystring: { locale?: string } }>("/projects/:projectId/plugin-browser-shortcuts", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return pluginServices.browserShortcuts(project.workspacePath, request.query.locale === "zh-CN" ? "zh-CN" : "en");
  });
  // An installed plugin's page opening one of its panels counts toward the same limit as its native code's.
  app.post<{ Params: { projectId: string }; Body: { plugin: string; panel: string } }>("/projects/:projectId/plugin-panel-open", {
    schema: { body: { type: "object", additionalProperties: false, required: ["plugin", "panel"], properties: { plugin: { type: "string", maxLength: 200 }, panel: { type: "string", maxLength: 64 } } } },
  }, async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    if (!isPluginId(request.body.plugin)) return reply.code(400).send({ error: "Plugin id is required" });
    try {
      await pluginServices.native.authorizePanelOpen(await projectFolderKey(project.workspacePath), request.body.plugin, request.body.panel);
      return reply.code(204).send();
    } catch (cause) {
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  app.post<{ Params: { projectId: string }; Body: { plugin?: unknown } }>("/projects/:projectId/plugin-browser-open", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    if (!options.browserDriver?.available) return reply.code(409).send({ error: "The browser is only in the desktop app" });
    const plugin = request.body?.plugin;
    if (typeof plugin !== "string" || !isPluginId(plugin)) return reply.code(400).send({ error: "Plugin id is required" });
    try {
      const folder = await projectFolderKey(project.workspacePath);
      await pluginServices.native.authorizeBrowserOpen(folder, plugin);
      return reply.code(204).send();
    } catch (cause) {
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  app.get<{ Params: { projectId: string }; Querystring: { locale?: string } }>("/projects/:projectId/plugin-canvas", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return pluginServices.canvas(project.workspacePath, request.query.locale === "zh-CN" ? "zh-CN" : "en");
  });
  // A plugin's settings: values for its page, secrets only as set or not.
  app.get<{ Params: { publisher: string; name: string }; Querystring: { locale?: string } }>("/plugin-store/:publisher/:name/settings-status", async (request, reply) => {
    try {
      return await pluginServices.native.runSettingsCommand(`${request.params.publisher}/${request.params.name}`, "settings-status", request.query.locale ?? "en");
    } catch (cause) {
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  app.post<{ Params: { publisher: string; name: string; command: string }; Querystring: { locale?: string } }>("/plugin-store/:publisher/:name/settings-actions/:command", async (request, reply) => {
    try {
      return await pluginServices.native.runSettingsCommand(`${request.params.publisher}/${request.params.name}`, request.params.command, request.query.locale ?? "en");
    } catch (cause) {
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  // Tries one of a plugin's MCP servers with its saved settings, from its Settings tab.
  app.post<{ Params: { publisher: string; name: string; server: string }; Querystring: { locale?: string } }>("/plugin-store/:publisher/:name/mcp-servers/:server/test", async (request, reply): Promise<PluginMcpResult | undefined> => {
    try {
      return await pluginServices.testMcpServer(`${request.params.publisher}/${request.params.name}`, request.params.server, request.query.locale === "zh-CN" ? "zh-CN" : "en",
        (name, definition) => pluginMcpHost.probe(`plugin-test:${name}`, name, definition, piAgentDirectory, "test"));
    } catch (cause) {
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  app.get<{ Params: { publisher: string; name: string } }>("/plugin-store/:publisher/:name/tool-access", async (request, reply) => {
    try { return await pluginToolApprovals.list(`${request.params.publisher}/${request.params.name}`); }
    catch (cause) { return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) }); }
  });
  app.delete<{ Params: { publisher: string; name: string }; Body: { key: string } }>("/plugin-store/:publisher/:name/tool-access", {
    schema: { body: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string", minLength: 1, maxLength: 200 } } } },
  }, async (request, reply) => {
    const id = `${request.params.publisher}/${request.params.name}`;
    try {
      await pluginToolApprovals.revoke(id, request.body.key);
      return await pluginToolApprovals.list(id);
    } catch (cause) { return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) }); }
  });
  app.get<{ Params: { publisher: string; name: string } }>("/plugin-store/:publisher/:name/configuration", async (request, reply) => {
    await pluginServices.ready();
    const entry = pluginServices.index.get(`${request.params.publisher}/${request.params.name}`);
    if (!entry) return reply.code(404).send({ error: "Plugin not installed" });
    return pluginServices.values.view(entry);
  });
  app.put<{ Params: { publisher: string; name: string }; Body: Record<string, string | boolean | null> }>("/plugin-store/:publisher/:name/configuration", {
    schema: { body: { type: "object", maxProperties: 100, additionalProperties: { anyOf: [{ type: "string", maxLength: 4096 }, { type: "boolean" }, { type: "null" }] } } },
  }, async (request, reply) => {
    try {
      await pluginServices.configure(`${request.params.publisher}/${request.params.name}`, request.body);
      return pluginServices.values.view(pluginServices.index.get(`${request.params.publisher}/${request.params.name}`)!);
    } catch (cause) {
      return reply.code(cause instanceof PluginConfigurationError ? 400 : 404).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  app.get<{ Params: { projectId: string } }>("/projects/:projectId/plugin-changes", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return pluginWrites.history(project);
  });
  app.post<{ Params: { projectId: string; changeId: string } }>("/projects/:projectId/plugin-changes/:changeId/undo", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try {
      return await pluginWrites.undo(project, request.params.changeId);
    } catch (cause) {
      if (cause instanceof CheckpointConflictError) return reply.code(409).send({ error: "Files this change wrote were changed again", conflicts: cause.conflicts });
      return pluginChangeReply(reply, cause);
    }
  });

  registerCheckpointRoutes(app, {
    store: checkpoints,
    snapshot: snapshotWorkspace, settle: (project) => pluginWrites.settle(project), writes: projectWrites, projects, conversations, agents, previews, events, history: checkpointHistory,
    pageToolRunning: (projectId, plugin, panel) => pageTools.running(projectId, plugin, panel),
    busy: projectWorking,
  });

  const networkSettingsSchema = {
    body: {
      type: "object", additionalProperties: false, required: ["mode", "proxyUrl", "noProxy"],
      properties: {
        mode: { type: "string", enum: ["auto", "manual", "direct"] },
        proxyUrl: { type: "string", maxLength: 2_000 },
        noProxy: { type: "string", maxLength: 4_000 },
      },
    },
  };
  app.get("/settings/project-location", async () => ({ ...(projects.location ? { location: projects.location } : {}), storage: projects.storage }));
  app.put<{ Body: { location: string | null } }>("/settings/project-location", {
    schema: { body: { type: "object", required: ["location"], additionalProperties: false, properties: { location: { anyOf: [{ type: "string", minLength: 1, maxLength: 4096 }, { type: "null" }] } } } },
  }, async (request, reply) => {
    try {
      await projects.setLocation(request.body.location ?? undefined);
      return { ...(projects.location ? { location: projects.location } : {}), storage: projects.storage };
    } catch (cause) {
      if (cause instanceof ProjectWorkspaceError) return reply.code(400).send({ error: cause.message });
      throw cause;
    }
  });
  app.get("/settings/network", async () => networkSettings.get());
  app.put<{ Body: NetworkSettings }>("/settings/network", { schema: networkSettingsSchema }, async (request, reply) => {
    try { return await networkSettings.update(request.body); }
    catch (cause) { return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) }); }
  });
  app.post("/settings/network/detect", async (_request, reply) => {
    try { return await networkSettings.detect(); }
    catch { return reply.code(502).send({ error: "Could not detect the system proxy. Check your system network settings." }); }
  });
  app.post<{ Body: NetworkSettings }>("/settings/network/test", { schema: networkSettingsSchema }, async (request, reply) => {
    try { return await networkSettings.test(request.body); }
    catch (cause) { return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) }); }
  });
  // beta.5.15: the projects, chats and settings to the new OhMyGame once it is installed (move-over.ts).
  const moveOverInstalledPlugins = async (): Promise<MoveOverInstalledPlugin[]> => {
    await pluginServices.ready();
    const installed: MoveOverInstalledPlugin[] = [];
    for (const id of new Set(pluginServices.index.entries().map((entry) => entry.id))) {
      const entry = pluginServices.index.get(id);
      if (!entry || entry.source === "project" || bundledPluginEntry(entry.root)) continue;
      installed.push({ id: entry.id, root: entry.root, official: entry.id.startsWith("ohmygame/") });
    }
    return installed;
  };
  app.post<{ Body: { omgPath?: string; uiPrefs?: MoveOverUiPrefs } | undefined }>("/move-over", async (request, reply) => {
    const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
      ? (request.body as Record<string, unknown>)
      : undefined;
    const omg = resolveOmgBinary(typeof body?.omgPath === "string" ? body.omgPath : undefined);
    if (!omg) return reply.code(409).send({ error: "The new OhMyGame isn't installed." });
    const { settings } = networkSettings.get();
    const uiPrefs = sanitizeMoveOverUiPrefs(body?.uiPrefs);
    try {
      return await moveOver({
        omg,
        dataDirectory,
        piAgentDirectory,
        projects: projects.list(),
        // As opening each board does, then the asset records.
        upgradeCanvas: async (project) => {
          for (const board of (await readCanvasIndex(project.workspacePath))?.boards ?? []) await canvasStore.board(project.id, board.id);
          await readProjectAssets(project.workspacePath);
        },
        pluginSecrets: () => pluginServices.values.allSecrets(),
        installedPlugins: await moveOverInstalledPlugins(),
        mcpServers: connections.allForMoveOver(),
        ...(settings.mode === "manual" && settings.proxyUrl.trim() ? { proxy: settings.proxyUrl.trim() } : {}),
        ...(settings.noProxy.trim() ? { proxyBypass: settings.noProxy.trim() } : {}),
        ...(projects.location ? { projectsFolder: projects.location } : {}),
        externalMcpEnabled: externalMcp.enabled,
        ...(cloudUserId ? { publisherId: cloudUserId } : {}),
        ...(uiPrefs ? { uiPrefs } : {}),
      });
    } catch (cause) {
      return reply.code(500).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  app.post("/move-over/backup", async (_request, reply) => {
    try {
      const { unmigratedPlugins } = classifyLegacyPlugins(await moveOverInstalledPlugins());
      return await exportLegacyBackupZip({
        outputPath: moveOverBackupPath(),
        projects: projects.list(),
        unmigratedPlugins,
      });
    } catch (cause) {
      return reply.code(500).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
  app.post("/move-over/guide", async (_request, reply) => {
    try {
      const { unmigratedPlugins } = classifyLegacyPlugins(await moveOverInstalledPlugins());
      const doneState = await readMoveOverDone(dataDirectory);
      return await writeMigrationGuideMarkdown({
        outputPath: moveOverGuidePath(),
        dataDirectory,
        piAgentDirectory,
        targetProjectsFolder: projects.location || path.join(homedir(), "Games"),
        projects: projects.list(),
        migrated: doneState.projects,
        keptInPlace: doneState.keptInPlace,
        unmigratedPlugins,
      });
    } catch (cause) {
      return reply.code(500).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  app.get("/settings/web-search", async () => webSearchSettings.get());

  app.get("/settings/file-history", () => fileHistorySettings.get());
  app.put<{ Body: { autoClearDays: number } }>("/settings/file-history", {
    schema: { body: { type: "object", additionalProperties: false, required: ["autoClearDays"], properties: { autoClearDays: { type: "integer", enum: [...FILE_HISTORY_AUTO_CLEAR_DAYS] } } } },
  }, async (request, reply) => {
    try {
      const result = await fileHistorySettings.set(request.body.autoClearDays);
      // The choice takes effect now for every project, not only at the next prune after a run.
      if (result.autoClearDays) void pruneAllCheckpoints(0);
      return result;
    } catch (cause) {
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  app.get("/settings/questions", () => questionnaireSettings.get());
  app.put<{ Body: { delaySeconds: number } }>("/settings/questions", {
    schema: { body: { type: "object", additionalProperties: false, required: ["delaySeconds"], properties: { delaySeconds: { type: "integer", enum: [0, 60, 180, 300] } } } },
  }, async (request, reply) => {
    try {
      const result = await questionnaireSettings.set(request.body.delaySeconds);
      if (!result.delaySeconds) agents.holdQuestionnaires();
      return result;
    } catch (cause) {
      return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  app.get("/settings/external-agents", externalAgentSettings);
  app.put<{ Body: UpdateExternalAgentSettings }>("/settings/external-agents", { schema: externalAgentSettingsSchema }, async (request) => {
    await externalMcp.setEnabled(request.body.enabled);
    return externalAgentSettings();
  });

  app.put<{ Body: UpdateWebSearchSettings }>("/settings/web-search", { schema: webSearchSettingsSchema }, async (request, reply) => {
    try {
      const settings = await webSearchSettings.update(request.body);
      invalidatePluginSessions();
      return settings;
    } catch (cause) {
      return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  // The person's own instructions for every project, and what OhMyGame tells
  // the agent in each kind of project, for Settings › Agents › Instructions.
  const agentInstructionsView = async (): Promise<AgentInstructionsView> => {
    const [custom, problem] = await Promise.all([agentInstructions.get(), agentInstructions.problem()]);
    return {
      custom,
      ...(problem ? { problem } : {}),
      builtIn: BUILT_IN_INSTRUCTION_TYPES.map((type) => ({
        type,
        // A general project as it starts: with its web preview on.
        text: appendSystemPromptForProject(type === "general" ? { type, webPreviewEnabled: true } : { type }).join("\n\n"),
      })),
    };
  };
  // The Browser panel's shared settings, and each project's tabs and visited sites.
  const browserError = (reply: FastifyReply, cause: unknown) =>
    reply.code(cause instanceof BrowserStoreError ? cause.statusCode : 500).send({ error: cause instanceof Error ? cause.message : String(cause) });
  app.get("/settings/browser", () => browserSettings.get());
  app.put<{ Body: unknown }>("/settings/browser", async (request, reply) => {
    try {
      return await browserSettings.set(request.body);
    } catch (cause) {
      return browserError(reply, cause);
    }
  });
  app.get<{ Params: { projectId: string } }>("/projects/:projectId/browser", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return projectBrowsers.get(projectStorage(project));
  });
  app.put<{ Params: { projectId: string }; Body: { tabs?: unknown; active?: unknown } }>("/projects/:projectId/browser/tabs", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try {
      return await projectBrowsers.setTabs(projectStorage(project), request.body ?? {});
    } catch (cause) {
      return browserError(reply, cause);
    }
  });
  app.post<{ Params: { projectId: string }; Body: { url?: unknown; title?: unknown } }>("/projects/:projectId/browser/visits", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try {
      await projectBrowsers.visit(projectStorage(project), request.body?.url, request.body?.title);
      return reply.code(204).send();
    } catch (cause) {
      return browserError(reply, cause);
    }
  });

  app.delete<{ Params: { projectId: string }; Body: { url?: unknown } }>("/projects/:projectId/browser/visits", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try {
      await projectBrowsers.forget(projectStorage(project), request.body?.url);
      return reply.code(204).send();
    } catch (cause) {
      return browserError(reply, cause);
    }
  });

  app.delete<{ Params: { projectId: string } }>("/projects/:projectId/browser/visits/all", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try {
      await projectBrowsers.clearVisits(projectStorage(project));
      return reply.code(204).send();
    } catch (cause) {
      return browserError(reply, cause);
    }
  });

  app.get("/settings/agent-instructions", agentInstructionsView);
  app.put<{ Body: { custom: string } }>("/settings/agent-instructions", { schema: agentInstructionsSchema }, async (request, reply) => {
    try {
      await agentInstructions.set(request.body.custom);
      // A session keeps the instructions it started with; idle ones start again with the new ones.
      invalidatePluginSessions();
      return await agentInstructionsView();
    } catch (cause) {
      return reply.code(cause instanceof AgentInstructionsError ? cause.statusCode : 500).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  app.get<{ Querystring: { locale?: string } }>("/composer/capabilities", async (request) => {
    const [plugins, skills] = await Promise.all([
      mentionablePlugins(request.query.locale),
      loadPiSkillCatalog(
        path.join(dataDirectory, "home-composer"),
        piAgentDirectory,
        async () => [
          ...await pluginServices.everyProjectSkills().catch(() => []),
          ...await skillLibrary.sessionSkills().catch(() => []),
        ],
      ),
    ]);
    return { plugins, skills } satisfies ConversationCapabilities;
  });

  const pluginSkillQuerySchema = {
    schema: {
      querystring: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1, maxLength: 1_000 } },
      },
    },
  } as const;

  app.get<{ Params: { pluginId: string }; Querystring: { id: string } }>("/plugins/:pluginId/skill-content", pluginSkillQuerySchema, async (request, reply) => {
    const owner = await storeSkillOwner(request.params.pluginId);
    if (!owner) return reply.code(404).send({ error: "Plugin not found" });
    try {
      const content = await readPluginSkillContent(owner.plugin, request.query.id, owner.root);
      return content === undefined
        ? reply.code(404).send({ error: "Plugin Skill not found" })
        : { id: request.query.id, content };
    } catch (cause) {
      if (cause instanceof PluginSkillContentError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });

  app.get<{ Params: { pluginId: string }; Querystring: { id: string } }>("/plugins/:pluginId/skill-file", pluginSkillQuerySchema, async (request, reply) => {
    const owner = await storeSkillOwner(request.params.pluginId);
    if (!owner) return reply.code(404).send({ error: "Installed plugin not found" });
    const filePath = await resolvePluginSkillFile(owner.plugin, request.query.id, owner.root);
    return filePath ? { path: filePath } : reply.code(404).send({ error: "Plugin Skill not found" });
  });

  app.get<{ Params: { pluginId: string } }>("/plugins/:pluginId/directory", async (request, reply) => {
    // A bundled plugin's folder is the app's own; only what the person installed opens.
    if (!isPluginId(request.params.pluginId)) return reply.code(404).send({ error: "Local plugin not found" });
    await pluginServices.ready();
    const entry = pluginServices.index.get(request.params.pluginId);
    return entry && !bundledPluginEntry(entry.root) ? { path: entry.root } : reply.code(404).send({ error: "Local plugin not found" });
  });

  // The type a folder chosen to open names, so the new-project dialog starts on it.
  app.post<{ Body: { workspacePath: string } }>("/projects/folder-type", {
    schema: { body: { type: "object", additionalProperties: false, required: ["workspacePath"], properties: { workspacePath: { type: "string", minLength: 1 } } } },
  }, async (request, reply) => {
    if (!path.isAbsolute(request.body.workspacePath)) return reply.code(400).send({ error: "Workspace path must be absolute" });
    const type = await projectFolderType(request.body.workspacePath);
    if (type) return { type };
    // A folder that doesn't say starts on the one plugin type its files look like, such as a Godot project's.
    if (await readProjectFile(request.body.workspacePath).catch(() => undefined)) return {};
    const recognized = await recognizeProjectTypes(request.body.workspacePath, pluginServices).catch(() => []);
    if (recognized.length !== 1) return {};
    const kinds: Record<string, string> = PLUGIN_PROJECT_KINDS;
    return { type: Object.keys(kinds).find((kind) => kinds[kind] === recognized[0]!.id) ?? recognized[0]!.id };
  });

  const exampleErrorReply = (request: FastifyRequest, reply: FastifyReply, cause: unknown) => {
    if (!(cause instanceof ExampleError)) throw cause;
    if (cause.code) request.log.warn({ err: cause }, "Could not prepare example");
    return reply.code(cause.statusCode).send({ error: cause.message, code: cause.code });
  };

  app.post<{ Body: CreateProjectRequest }>("/projects", { schema: createProjectSchema }, async (request, reply) => {
    try {
      if (request.body?.exampleId) {
        const project = await examples.createProject(projects, request.body.exampleId, {
          type: request.body.type,
          name: request.body.name,
          workspacePath: request.body.workspacePath,
        });
        return reply.code(201).send(project);
      }
      // A registered workspace is reopened unchanged; connecting it to a plugin is
      // an explicit step in its connection panel.
      const existing = request.body?.workspacePath ? await projects.findByWorkspace(request.body.workspacePath) : undefined;
      if (existing) return reply.code(200).send(existing);
      const kindRequested = request.body?.type ?? "web-game";
      const canonicalType = projectTypeForCreation(kindRequested);
      const projectType = request.body?.projectType ?? (canonicalType !== kindRequested ? canonicalType : undefined);
      if (projectType) {
        const selected = (await availableProjectTypes(pluginServices)).find((type) => type.id === projectType);
        if (!selected?.plugin) return reply.code(400).send({ error: `${projectType} is not an available plugin project type` });
        // A chosen folder that already holds files is taken on as it is; an empty one starts from the type.
        const adopting = request.body.workspacePath ? (await readdir(request.body.workspacePath).catch(() => [])).some((item) => item !== ".DS_Store") : false;
        if (adopting) {
          try {
            await adoptTypedProject({ folder: request.body.workspacePath!, type: selected.id, services: pluginServices });
          } catch (cause) {
            throw new ExampleError(cause instanceof Error ? cause.message : String(cause), 400);
          }
        }
        const { kind, pluginType } = (adopting ? await projectKindAt(request.body.workspacePath!, pluginServices) : undefined) ?? projectKind(selected);
        const project = await projects.create(request.body.name, kind, request.body.workspacePath, pluginType);
        if (!adopting) {
          try {
            await createTypedProject({ folder: project.workspacePath, type: selected.id, name: project.name, services: pluginServices, plugins: { [selected.plugin.id]: selected.plugin.version } });
          } catch (cause) {
            // Only the registration is taken back; a folder the person chose is left as it is.
            await projects.delete(project.id, { registrationOnly: true });
            throw new ExampleError(cause instanceof Error ? cause.message : String(cause), 400);
          }
        }
        await projects.storeSettings(project.id);
        return reply.code(201).send(project);
      }
      const project = await projects.create(request.body?.name, kindRequested, request.body?.workspacePath);
      return reply.code(201).send(project);
    } catch (cause) {
      if (cause instanceof ProjectWorkspaceError) {
        return reply.code(400).send({ error: cause.message });
      }
      return exampleErrorReply(request, reply, cause);
    }
  });

  // A plugin workspace's project opens from the Plugins page, not from the list of projects.
  app.get("/projects", async () => projects.list().filter((project) => project.type !== "plugin"));

  const projectActivity = () => ({
    activity: agents.projectActivity(),
    names: projects.list().map(({ id, name, nameSource }) => ({ id, name, nameSource })),
  });

  app.get("/projects/activity", async () => projectActivity());

  // Event streams stay open until the client leaves, so app.close() would wait on them. Closing ends each stream
  // and releases its subscription and heartbeat before the server stops.
  const eventStreams = new Set<() => void>();
  const openEventStream = (request: FastifyRequest, reply: FastifyReply) => {
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    reply.raw.write(": connected\n\n");
    /** Keeps the stream alive until either side closes it, then calls release. */
    return (release: () => void) => {
      const heartbeat = setInterval(() => reply.raw.write(": heartbeat\n\n"), 15_000);
      const close = () => {
        if (!eventStreams.delete(close)) return;
        clearInterval(heartbeat);
        release();
        reply.raw.end();
      };
      eventStreams.add(close);
      request.raw.once("close", close);
    };
  };
  app.addHook("preClose", async () => {
    examples.stopDownloads();
    for (const close of [...eventStreams]) close();
  });

  const watchCanvas = createCanvasWatches();
  app.get<{ Params: { projectId: string } }>("/projects/:projectId/canvas/events", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const keepOpen = openEventStream(request, reply);
    // What changed, as a list of scopes to read again; operations on a board come as they were applied.
    const send = (event: unknown) => reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    const unwatch = watchCanvas(project.workspacePath, send), stopOps = canvasStore.onOps(project.id, send);
    keepOpen(() => { unwatch(); stopOps(); });
  });


  app.get("/projects/activity/events", async (request, reply) => {
    const keepOpen = openEventStream(request, reply);
    let sent = "";
    const send = (snapshot: string) => {
      if (snapshot === sent) return;
      sent = snapshot;
      reply.raw.write(`event: activity\ndata: ${snapshot}\n\n`);
    };
    activityStreams.add(send);
    send(JSON.stringify(projectActivity()));
    keepOpen(() => activityStreams.delete(send));
  });

  app.get("/examples", async () => examples.list());

  // Core project types and those installed plugins contribute.
  app.get<{ Querystring: { locale?: string } }>("/project-types", async (request) =>
    availableProjectTypes(pluginServices, request.query.locale === "zh-CN" ? "zh-CN" : "en"));

  app.post<{ Params: { exampleId: string } }>("/examples/:exampleId/play", async (request, reply) => {
    try {
      return { url: await examples.playUrl(request.params.exampleId) };
    } catch (cause) {
      return exampleErrorReply(request, reply, cause);
    }
  });

  app.get<{ Params: { exampleId: string } }>("/examples/:exampleId/cover", async (request, reply) => {
    const cover = await examples.cover(request.params.exampleId);
    if (!cover) return reply.code(404).send({ error: "Example not found" });
    reply.header("content-type", "image/webp");
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(cover);
  });


  const textGenerationOptions = {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["instruction"],
        properties: {
          instruction: { type: "string", minLength: 1, maxLength: 12_000 },
          referenceSource: {
            type: "object", additionalProperties: false, required: ["boardId", "nodeId"],
            properties: {
              boardId: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,100}$" },
              nodeId: { type: "string", minLength: 1, maxLength: 120 },
            },
          },
          reasoningLevel: { type: "string", enum: AGENT_REASONING_LEVELS },
          nativeReasoningLevel: { type: "string", minLength: 1, maxLength: 100 },
          model: {
            type: "object",
            additionalProperties: false,
            required: ["provider", "id"],
            properties: { provider: { type: "string", minLength: 1, maxLength: 100 }, id: { type: "string", minLength: 1, maxLength: 200 } },
          },
        },
      },
    },
    bodyLimit: 32_000,
  };

  const generateText = async (request: FastifyRequest<{ Params: { projectId: string; documentId?: string; tableId?: string }; Body: AssetCanvasTextGenerationRequest & { revision?: string } }>, reply: FastifyReply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    let document: CanvasDocumentDetail | undefined;
    let table: CanvasTableDetail | undefined;
    if (request.params.documentId) {
      try { document = await canvasStore.read(project.id, request.params.documentId); }
      catch (cause) { return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) }); }
      if (!document) return reply.code(404).send({ error: "Document not found" });
      if (document.revision !== request.body.revision) return reply.code(409).send({ error: "The document changed. Retry with the latest version." });
    }
    if (request.params.tableId) {
      try { table = await canvasStore.table(project.id, request.params.tableId); }
      catch (cause) { return reply.code(cause instanceof CanvasError ? cause.statusCode : 500).send({ error: cause instanceof Error ? cause.message : String(cause) }); }
      if (table.revision !== request.body.revision) return reply.code(409).send({ error: "The table changed. Retry with the latest version." });
    }
    if (request.body.model && !isAgentRuntimeId(request.body.model.provider) && !providerEnabled(request.body.model.provider))
      return reply.code(409).send({ error: "The selected provider is disabled. Enable it in Settings to continue." });
    const model = await textModels.choose(request.body.model, project.workspacePath);
    if (!model) return reply.code(409).send(request.body.model ? { error: "The selected language model is not available" } : { error: "No language model is set up. Connect a provider in Settings → Providers, or turn on a coding agent in Settings → Agents.", code: NO_TEXT_MODEL });
    const selected = model.ref;
    let effort: { reasoningLevel?: AgentReasoningLevel; nativeReasoningLevel?: string };
    if (model.kind === "pi") {
      if (request.body.nativeReasoningLevel !== undefined) return reply.code(400).send({ error: "Native reasoning is only available for coding agents" });
      if (request.body.reasoningLevel && !supportedReasoningLevels(model.model).includes(request.body.reasoningLevel)) {
        return reply.code(400).send({ error: "The selected language model does not support this reasoning level" });
      }
      effort = { reasoningLevel: effectiveReasoningLevel(model.model, request.body.reasoningLevel, defaultReasoningLevel(project.workspacePath, piAgentDirectory)) };
    } else {
      if (request.body.reasoningLevel !== undefined) return reply.code(400).send({ error: "Use nativeReasoningLevel for a coding agent's model" });
      const level = request.body.nativeReasoningLevel;
      if (level && !model.model.nativeReasoningLevels?.includes(level)) return reply.code(400).send({ error: "The selected language model does not support this reasoning level" });
      effort = level ? { nativeReasoningLevel: level } : {};
    }
    try {
      const references = request.body.referenceSource ? await resolveCanvasTextReferences(project.workspacePath, request.body.referenceSource, request.params.documentId) : [];
      if (document) {
        const result = await generateDesignDocumentMarkdown(textModels, model, document.document, request.body.instruction, effort, references);
        return { ...result, model: selected, revision: document.revision };
      }
      if (table) {
        const result = await generateDesignTable(textModels, model, table.table, request.body.instruction, effort);
        return { ...result, model: selected, revision: table.revision };
      }
      const text = await generateCreativeText(textModels, model, request.body.instruction, effort, references);
      if (!text) return reply.code(502).send({ error: "The language model returned no text" });
      return { text, model: selected };
    } catch (cause) {
      return reply.code(cause instanceof CanvasError ? cause.statusCode : 502).send({ error: cause instanceof Error ? cause.message : String(cause), ...(cause instanceof ModelAnswerError && cause.code ? { errorCode: cause.code } : {}) });
    }
  };

  app.post<{ Params: { projectId: string }; Body: AssetCanvasTextGenerationRequest }>(
    "/projects/:projectId/canvas/text/generate", textGenerationOptions,
    generateText,
  );

  const resourceGenerationOptions = { ...textGenerationOptions, schema: { body: { ...textGenerationOptions.schema.body, required: ["instruction", "revision"], properties: { ...textGenerationOptions.schema.body.properties, revision: { type: "string", minLength: 1, maxLength: 100 } } } } };
  app.post<{ Params: { projectId: string; documentId: string }; Body: CanvasDocumentGenerationRequest }>(
    "/projects/:projectId/canvas/documents/:documentId/generate",
    resourceGenerationOptions,
    generateText,
  );
  app.post<{ Params: { projectId: string; tableId: string }; Body: CanvasTableGenerationRequest }>(
    "/projects/:projectId/canvas/tables/:tableId/generate", resourceGenerationOptions, generateText,
  );

  app.patch<{ Params: { projectId: string }; Body: { name: string } }>(
    "/projects/:projectId",
    { schema: renameProjectSchema },
    async (request, reply) => {
      try {
        const project = await projects.rename(request.params.projectId, request.body.name);
        publishProjectRenamed(project);
        return project;
      } catch (cause) {
        return reply.code((cause as Error).message.startsWith("Project not found") ? 404 : 400).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  const syncRunSettings = async (before: ProjectState, project: ProjectState) => {
    if (webPreviewSettingsChanged(before, project)) {
      const running = before.preview.status === "ready" || before.preview.status === "starting";
      await previews.stop(project, "settings");
      await projects.refreshPreviewReadiness(project.id);
      // Preview capability and run settings affect both agent tools and its prompt.
      agents.invalidateProjectSessions(project.id);
      if (running && supportsWebPreview(project) && project.preview.status !== "waiting") void previews.start(project, false, false).catch(() => {});
    }
    void previews.automatic(project).catch(() => {});
    events.publish(project.id, "project.updated", { project: structuredClone(project) });
    return project;
  };

  app.put<{
    Params: { projectId: string };
    Body: ProjectRunSettings;
  }>(
    "/projects/:projectId/settings/run",
    { schema: runSettingsSchema },
    async (request, reply) => {
      const existing = projects.get(request.params.projectId);
      if (!existing) return reply.code(404).send({ error: "Project not found" });
      const before = { ...existing };
      try {
        const project = await projects.setRunSettings(request.params.projectId, request.body);
        return await syncRunSettings(before, project);
      } catch (cause) {
        return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  // Each kind is a model, "off" for the agent not to generate it, or left out to follow the global setting.
  app.put<{ Params: { projectId: string }; Body: Partial<Record<MediaModelUsage, AgentModelRef | "off">> }>(
    "/projects/:projectId/settings/generation-models",
    { schema: { body: { type: "object", additionalProperties: true, properties: Object.fromEntries(MEDIA_MODEL_USAGES.map((usage) => [usage, { anyOf: [modelRefSchema, { const: "off" }] }])) } } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      if (Object.keys(request.body).some((key) => !(MEDIA_MODEL_USAGES as readonly string[]).includes(key))) return reply.code(400).send({ error: "Unknown generation model setting" });
      const off = MEDIA_MODEL_USAGES.filter((usage) => request.body[usage] === "off");
      const models = Object.fromEntries(Object.entries(request.body).filter(([, value]) => value !== "off")) as MediaModelDefaults;
      for (const [usage, generator] of [["image", providerImages], ["video", providerVideos], ["3d", providerModels3D]] as const) {
        const ref = models[usage];
        const previous = project.mediaModelDefaults?.[usage];
        if (!ref || (ref.provider === previous?.provider && ref.id === previous.id)) continue;
        const catalog = await generator.catalog();
        if (!catalog.models.some((model) => model.provider === ref.provider && model.id === ref.id)) {
          return reply.code(400).send({ error: `The selected ${usage === "3d" ? "3D" : usage} model is not available` });
        }
      }
      for (const kind of AUDIO_KINDS) {
        const ref = models[kind];
        const previous = project.mediaModelDefaults?.[kind];
        if (!ref || (ref.provider === previous?.provider && ref.id === previous.id)) continue;
        if (!(await providerAudio.catalog()).models.some((model) => model.provider === ref.provider && model.id === ref.id && model.capabilities.produces.includes(kind))) {
          return reply.code(400).send({ error: `The selected ${kind.replace("-", " ")} model is not available` });
        }
      }
      return projects.setMediaModelDefaults(project.id, models, off);
    },
  );

  app.post<{ Querystring: { name?: string }; Body: unknown }>("/projects/import", {
    schema: { querystring: { type: "object", additionalProperties: false, properties: { name: { type: "string", maxLength: 255 } } } },
  }, async (request, reply) => {
    // Other content types arrive parsed, for example as JSON objects, which are not archives.
    const body = request.body;
    const upload = Buffer.isBuffer(body) ? body
      : body && typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function" ? body as AsyncIterable<Buffer | string>
        : undefined;
    if (!upload) return reply.code(400).send({ error: "Choose a project archive to import." });
    try {
      const imported = await importProjectArchive(projects, upload, {
        name: request.query.name,
        // A plain folder takes the one plugin type its files look like, as Import folder starts on it; a project
        // it can't be sure of stays a web game.
        recognize: async (workspace) => {
          const recognized = await recognizeProjectTypes(workspace, pluginServices).catch(() => []);
          if (recognized.length !== 1) return;
          await adoptTypedProject({ folder: workspace, type: recognized[0]!.id, services: pluginServices })
            .catch((err) => app.log.warn({ err }, "Could not take on the imported folder's type"));
        },
      });
      // A plugin's type previews as the version its `ohmygame.json` pins says.
      await syncPluginType(imported).catch((err) => app.log.warn({ err, projectId: imported.id }, "Could not update the project's plugin type"));
      return reply.code(201).send(projects.get(imported.id) ?? imported);
    } catch (cause) {
      if (cause instanceof ProjectArchiveError) return reply.code(cause.statusCode).send({ error: cause.message });
      if (cause instanceof ProjectWorkspaceError) return reply.code(400).send({ error: cause.message });
      throw cause;
    }
  });

  app.post<{ Params: { projectId: string } }>("/projects/:projectId/duplicate", async (request, reply) => {
    try {
      return reply.code(201).send(await projects.duplicate(request.params.projectId));
    } catch (cause) {
      return reply.code((cause as Error).message.startsWith("Project not found") ? 404 : 400).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  // `?keep=1` removes the project from OhMyGame and keeps its files: see ProjectStore.remove.
  app.delete<{ Params: { projectId: string }; Querystring: { keep?: string } }>("/projects/:projectId", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    // A project reads as idle from the end of a run, a little before its turn is closed; what is asked of it then waits.
    await agents.turnsClosed(project.id);
    if (agents.isProjectBusy(project.id)) return reply.code(409).send({ error: "Wait for the agent to finish before deleting this project" });
    const keep = request.query.keep === "1";
    try {
      const movedTo = await removeProject(project, keep);
      return keep ? reply.send({ movedTo }) : reply.code(204).send();
    } catch (cause) {
      if (cause instanceof OpenEditorError) return reply.code(409).send({ error: cause.message, editor: cause.editor });
      throw cause;
    }
  });
  /** Lets go of everything the app holds for a project, before its files go. */
  async function forgetProject(project: ProjectState): Promise<void> {
    await previews.forget(project);
    gameTuning.forget(project);
    agents.forgetProject(project.id);
    conversations.forget(project);
    for (const [key, driver] of agentPlaytests) {
      if (!key.startsWith(`${project.id}:`)) continue;
      await driver.cleanup();
      agentPlaytests.delete(key);
    }
    closePluginGame(project.id);
    await conversationImages.removeProject(project.id);
    await canvasStore.cancelProject(project.id);
    await canvasStore.waitForProject(project.id);
    // A snapshot that is still being taken writes into the folder that is about to be removed.
    await checkpoints.settled(project);
    await pluginServices.closeProject(project.workspacePath).catch(() => {});
    fileWatches.close(project.workspacePath);
  }
  function removeProject(project: ProjectState, keep = false) {
    return projectWrites.exclusive(project.id, async () => {
      const release = await pluginServices.hosts.editors.guardRemoval(project.workspacePath);
      try {
        await forgetProject(project);
        if (keep) return await projects.remove(project.id);
        await projects.delete(project.id);
      } finally {
        release();
      }
    });
  }

  registerCommunityRoutes(app, publisher, projects);

  registerMediaRoutes(app, {
    projects, sources: librarySources,
    addFromSource: (projectId, source, item, signal) => assetSearch.addFromSource({ projectId, workspacePath: projects.get(projectId)!.workspacePath }, source, item, signal),
  });
  registerModelThumbnailRoutes(app, path.join(dataDirectory, "cache", "model-thumbnails"), projects);

  app.get<{ Params: { projectId: string } }>("/projects/:projectId", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    return project ?? reply.code(404).send({ error: "Project not found" });
  });

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/cover", async (request, reply) => {
    if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
    const cover = await projects.cover(request.params.projectId);
    if (!cover) return reply.code(404).send({ error: "Project cover not found" });
    reply.header("content-type", "image/webp");
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(cover);
  });

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/cover/state", async (request, reply) => {
    if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
    reply.header("cache-control", "no-store");
    return projects.coverState(request.params.projectId);
  });

  app.put<{ Params: { projectId: string }; Body: { mode?: string } }>("/projects/:projectId/cover/state", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const mode = request.body?.mode;
    if (mode !== "auto" && mode !== "custom") return reply.code(400).send({ error: "Invalid cover mode" });
    await projects.setCoverMode(project.id, mode);
    return reply.code(204).send();
  });

  app.put<{ Params: { projectId: string }; Querystring: { source?: string }; Body: Buffer }>("/projects/:projectId/cover", async (request, reply) => {
    if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
    const source = request.query.source ?? "custom";
    if (source !== "auto" && source !== "custom") return reply.code(400).send({ error: "Invalid cover source" });
    if (!isWebp(request.body)) return reply.code(400).send({ error: "Project cover must be a WebP image" });
    await projects.setCover(request.params.projectId, request.body, source);
    return reply.code(204).send();
  });

  app.delete<{ Params: { projectId: string } }>("/projects/:projectId/cover", async (request, reply) => {
    if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
    await projects.setCoverMode(request.params.projectId, "auto");
    return reply.code(204).send();
  });

  app.put<{ Params: { projectId: string }; Body: Omit<ProjectAppearance, "logo"> }>(
    "/projects/:projectId/appearance",
    { schema: projectAppearanceSchema },
    async (request, reply) => {
      if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
      const project = await projects.setAppearance(request.params.projectId, request.body);
      publishProjectRenamed(project);
      return project;
    },
  );

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/logo", async (request, reply) => {
    if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
    const logo = await projects.logo(request.params.projectId);
    if (!logo) return reply.code(404).send({ error: "Project logo not found" });
    reply.header("content-type", "image/webp");
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(logo);
  });

  app.put<{ Params: { projectId: string }; Body: Buffer }>("/projects/:projectId/logo", async (request, reply) => {
    if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
    if (!isWebp(request.body)) return reply.code(400).send({ error: "Project logo must be a WebP image" });
    if (request.body.length > MAX_PROJECT_LOGO_BYTES) return reply.code(413).send({ error: "Project logo is too large" });
    const project = await projects.setLogo(request.params.projectId, request.body);
    publishProjectRenamed(project);
    return project;
  });

  app.delete<{ Params: { projectId: string } }>("/projects/:projectId/logo", async (request, reply) => {
    if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
    const project = await projects.setLogo(request.params.projectId, undefined);
    publishProjectRenamed(project);
    return project;
  });

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/git/changes", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return listWorkspaceGitChanges(project.workspacePath);
  });

  app.get<{ Params: { projectId: string }; Querystring: { path: string } }>(
    "/projects/:projectId/git/file",
    { schema: { querystring: assetPathQuerySchema } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      try { return await readWorkspaceGitFile(project.workspacePath, request.query.path); }
      catch (cause) {
        if (cause instanceof WorkspaceError) return reply.code(cause.code === "ENOENT" ? 404 : 400).send({ error: cause.message });
        throw cause;
      }
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { directory?: string } }>("/projects/:projectId/files", {
    schema: { querystring: { type: "object", properties: { directory: { type: "string", maxLength: 4096 } } } },
  }, async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    let files: WorkspaceFile[];
    try { files = await listWorkspaceFiles(project.workspacePath, request.query.directory); }
    catch (cause) {
      if (cause instanceof WorkspaceError) return reply.code(cause.code === "ENOENT" ? 404 : 400).send({ error: cause.message });
      throw cause;
    }
    return files.map((file) => file.mediaType
      ? { ...file, origin: !file.origin || file.origin === "unknown" ? "workspace" : file.origin, purpose: file.purpose ?? "asset" }
      : file);
  });

  app.post<{ Params: { projectId: string }; Body: { parent?: string; name: string; kind: "file" | "folder" } }>("/projects/:projectId/files", {
    schema: { body: { type: "object", additionalProperties: false, required: ["name", "kind"], properties: {
      parent: { type: "string", maxLength: 1000 }, name: { type: "string", minLength: 1, maxLength: 200 }, kind: { enum: ["file", "folder"] },
    } } },
  }, async (request, reply) => {
    try { return reply.code(201).send({ path: await projects.createWorkspaceEntry(request.params.projectId, request.body.parent ?? "", request.body.name, request.body.kind) }); }
    catch (cause) {
      if (cause instanceof ProjectAssetError || cause instanceof CanvasError) return reply.code(cause.statusCode).send({ error: cause.message });
      if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
      throw cause;
    }
  });

  app.patch<{ Params: { projectId: string }; Querystring: { path: string }; Body: { name: string } }>("/projects/:projectId/files", { schema: renameAssetSchema }, async (request, reply) => {
    try { return { path: await projects.renameWorkspaceEntry(request.params.projectId, request.query.path, request.body.name) }; }
    catch (cause) {
      if (cause instanceof ProjectAssetError || cause instanceof CanvasError) return reply.code(cause.statusCode).send({ error: cause.message });
      if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
      throw cause;
    }
  });

  app.delete<{ Params: { projectId: string }; Querystring: { path: string } }>("/projects/:projectId/files", { schema: { querystring: assetPathQuerySchema } }, async (request, reply) => {
    try { await projects.deleteWorkspaceEntry(request.params.projectId, request.query.path); return reply.code(204).send(); }
    catch (cause) {
      if (cause instanceof ProjectAssetError || cause instanceof CanvasError) return reply.code(cause.statusCode).send({ error: cause.message });
      if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
      throw cause;
    }
  });

  app.get<{ Params: { projectId: string }; Querystring: { path: string } }>(
    "/projects/:projectId/files/location",
    { schema: { querystring: assetPathQuerySchema } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      try {
        return { path: await locateWorkspaceEntry(project.workspacePath, request.query.path) };
      } catch (cause) {
        if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
        throw cause;
      }
    },
  );

  app.patch<{ Params: { projectId: string }; Querystring: { path: string }; Body: { name: string } }>(
    "/projects/:projectId/assets",
    { schema: renameAssetSchema },
    async (request, reply) => {
      if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
      try {
        return { path: await projects.renameAsset(request.params.projectId, request.query.path, request.body.name) };
      } catch (cause) {
        if (cause instanceof ProjectAssetError) return reply.code(cause.statusCode).send({ error: cause.message });
        if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
        throw cause;
      }
    },
  );

  app.delete<{ Params: { projectId: string }; Querystring: { path: string } }>(
    "/projects/:projectId/assets",
    { schema: { querystring: assetPathQuerySchema } },
    async (request, reply) => {
      if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
      try {
        await projects.deleteAsset(request.params.projectId, request.query.path);
        return reply.code(204).send();
      } catch (cause) {
        if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
        throw cause;
      }
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { path?: string } }>(
    "/projects/:projectId/files/content",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      if (!request.query.path) return reply.code(400).send({ error: "File path is required" });
      try {
        return await readWorkspaceFile(project.workspacePath, request.query.path);
      } catch (cause) {
        if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
        throw cause;
      }
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { path?: string; thumbnail?: string } }>(
    "/projects/:projectId/files/raw",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      if (!request.query.path) return reply.code(400).send({ error: "File path is required" });
      try {
        const media = await getWorkspaceMedia(project.workspacePath, request.query.path);
        let thumbnail: Buffer | undefined;
        if (request.query.thumbnail === "tile") {
          if (media.mediaType === "video") {
            if (media.size <= LIBRARY_UPLOAD_MAX_BYTES) {
              const { workspaceVideoPoster } = await import("./media-tools.js");
              thumbnail = await workspaceVideoPoster(media.absolutePath, media.contentType, request.signal);
            }
            if (!thumbnail) return reply.code(204).header("cache-control", "no-store").send();
          } else thumbnail = await workspaceImageThumbnail(media.absolutePath, media.contentType, media.size, request.signal);
        }
        return reply
          .type(thumbnail ? (media.mediaType === "video" ? "image/jpeg" : "image/webp") : media.contentType)
          .header("content-length", thumbnail?.length ?? media.size)
          .header("cache-control", "no-store")
          .header("x-content-type-options", "nosniff")
          .send(thumbnail ?? createReadStream(media.absolutePath));
      } catch (cause) {
        if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
        throw cause;
      }
    },
  );

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/conversations", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return conversations.list(project);
  });

  app.get<{ Querystring: { runtimes?: string; profiles?: string; background?: string } }>("/models", async (request, reply) => {
    let profiles: unknown = {};
    try { profiles = request.query.profiles ? JSON.parse(request.query.profiles) : {}; } catch { return reply.code(400).send({ error: "Invalid account profile selections" }); }
    if (!isAccountProfileIds(profiles)) return reply.code(400).send({ error: "Invalid account profile selections" });
    for (const runtime of ACCOUNT_RUNTIME_IDS) if (profiles[runtime]) profiles[runtime] = agentRuntimes.settings.resolveProfileId(runtime, profiles[runtime]);
    const runtime = await getModelRuntime();
    const loadingProviders = catalogRefresh.schedule(runtime);
    const available = resolveModels(runtime, (await runtime.getAvailable()).filter((model) => providerEnabled(model.provider)));
    const models = available.filter((model) => providerModelSettings.isVisible(model));
    const hidden = available.filter((model) => !providerModelSettings.isVisible(model));
    const defaultModel = findAgentModel(models, configuredDefaultModel(dataDirectory, piAgentDirectory));
    const summary = (model: RuntimeModel) => ({
      provider: model.provider,
      providerName: runtime.getProvider(model.provider)?.name ?? model.provider,
      id: model.id,
      name: model.name,
      reasoningLevels: supportedReasoningLevels(model),
    });
    // Coding agents' models marked standalone also answer outside conversations.
    const agents = request.query.runtimes === "1"
      ? await agentRuntimes.models(profiles, { background: request.query.background === "1" })
      : { models: [], loading: [] };
    const nativeDefaults = request.query.runtimes === "1" ? agentRuntimes.settings.defaultModel() : undefined;
    const nativeDefault = nativeDefaults ? findAgentModel(agents.models, nativeDefaults.model) : undefined;
    // What answers outside a conversation by default, as TextModels chooses it without a project.
    const textDefault = request.query.runtimes === "1"
      ? (nativeDefault?.standalone ? nativeDefault : undefined) ?? defaultModel ?? models[0] ?? agents.models.find((model) => model.standalone)
      : undefined;
    return {
      models: [...models.map(summary), ...agents.models],
      ...(loadingProviders.length ? { loadingProviders } : {}),
      ...(agents.loading.length ? { loadingRuntimes: agents.loading } : {}),
      ...(hidden.length ? { hiddenModels: hidden.map(summary) } : {}),
      ...(nativeDefault ? { defaultModel: { provider: nativeDefault.provider, id: nativeDefault.id }, ...(nativeDefaults?.nativeReasoningLevel ? { defaultNativeReasoningLevel: nativeDefaults.nativeReasoningLevel } : {}) } : defaultModel ? { defaultModel: { provider: defaultModel.provider, id: defaultModel.id } } : {}),
      ...(textDefault ? { textDefaultModel: { provider: textDefault.provider, id: textDefault.id } } : {}),
      defaultReasoningLevel: defaultReasoningLevel(dataDirectory, piAgentDirectory),
    };
  });

  app.put<{ Body: UpdateAgentDefaultsRequest }>("/models/default", { schema: agentDefaultsSchema }, async (request, reply) => {
    if (isAgentRuntimeId(request.body.model.provider)) {
      if (request.body.reasoningLevel !== undefined) return reply.code(400).send({ error: "Use nativeReasoningLevel for a coding agent's model" });
      const native = await agentRuntimes.model(request.body.model.provider, request.body.model.id);
      if (!native) return reply.code(400).send({ error: "Model is not available" });
      const level = request.body.nativeReasoningLevel;
      if (level && !native.nativeReasoningLevels?.includes(level)) return reply.code(400).send({ error: "Reasoning level is not available for this model" });
      await agentRuntimes.settings.setDefaultModel({ model: { provider: request.body.model.provider, id: native.id }, ...(level ? { nativeReasoningLevel: level } : {}) });
      return reply.code(204).send();
    }
    if (request.body.nativeReasoningLevel !== undefined) return reply.code(400).send({ error: "Native reasoning is only available for coding agents" });
    if (request.body.reasoningLevel === undefined) return reply.code(400).send({ error: "Invalid agent defaults" });
    if (!providerEnabled(request.body.model.provider)) return reply.code(400).send({ error: "Provider is disabled" });
    const model = await availableModel(request.body.model.provider, request.body.model.id);
    if (!model) return reply.code(400).send({ error: "Model is not available" });
    if (!supportedReasoningLevels(model).includes(request.body.reasoningLevel)) {
      return reply.code(400).send({ error: "Reasoning level is not available for this model" });
    }
    const settings = SettingsManager.create(dataDirectory, piAgentDirectory);
    settings.setDefaultModelAndProvider(model.provider, model.id);
    settings.setDefaultThinkingLevel(request.body.reasoningLevel);
    await settings.flush();
    const failure = settings.drainErrors()[0];
    if (failure) throw failure.error;
    await agentRuntimes.settings.setDefaultModel(undefined);
    return reply.code(204).send();
  });

  // The new game dialog's random idea: from the model the person chose when it
  // can answer outside a conversation, else the default; without any, the
  // dialog uses its own.
  app.post<{ Body: { type: BuiltinProjectType; locale: string; model?: AgentModelRef; avoid?: string } }>("/ideas/game", { schema: gameIdeaSchema }, async (request, reply) => {
    const model = (request.body.model && await textModels.choose(request.body.model)) || await textModels.choose(undefined);
    if (!model) return reply.code(409).send({ error: "No language model is available" });
    const idea = await generateGameIdea(textModels, model, request.body, AbortSignal.timeout(model.kind === "agent" ? 60_000 : 30_000)).catch(() => undefined);
    if (!idea) return reply.code(502).send({ error: "The language model returned no idea" });
    return { idea };
  });

  const providerSummaries = async (locale: PluginLocale = "en") => {
    await pluginModelProvidersReady;
    await pluginModelProviders.settled();
    const [piProviders, customProviders] = await Promise.all([
      modelAuth.providers(),
      providerModelSettings.customProviderCatalog(),
    ]);
    const customModels = new Map(customProviders.map((provider) => [provider.id, provider]));
    const customImageProviders = new Set(customProviders
      .filter((provider) => CUSTOM_IMAGE_MODEL_APIS.some((api) => api === provider.api)).map((provider) => provider.id));
    const image = openAIImages.get();
    const providers = piProviders
      .map((provider) => {
        const custom = customModels.get(provider.id);
        const plugin = pluginModelProviders.info(provider.id, locale);
        const imageConfigured = provider.id === "openai" && (image.mode === "separate" ? image.configured : image.mode === "connection" && provider.configured && provider.credentialType !== "oauth");
        const configured = provider.configured || imageConfigured;
        return {
          ...provider,
          // Set up on the plugin's page, not by signing in here.
          ...(plugin ? { name: pluginModelProviders.title(provider.id, locale) ?? provider.name, methods: [], plugin } : {}),
          configured,
          ...(provider.id === "openai" ? { languageConfigured: provider.configured, imageConfigured } : {}),
          enabled: providerEnabled(provider.id),
          custom: providerModelSettings.isCustom(provider.id),
          ...(custom?.preset ? { preset: custom.preset } : {}),
          status: configured ? "connected" as const : "not_configured" as const,
          capabilities: plugin ? pluginModelProviders.capabilities(provider.id)
            : custom?.modelConfigurationVersion === 2
            ? [...new Set(custom.models.flatMap(modelUsageList))]
            : provider.id === "openrouter"
            ? ["language", "image", "video"] as const
            : provider.id === "openai" || customImageProviders.has(provider.id) ? ["language", "image"] as const : ["language"] as const,
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name));
    // A plugin's provider waiting for its key isn't in the model runtime yet.
    const pluginProviders = pluginModelProviders.list()
      .filter((item) => !piProviders.some((provider) => provider.id === item.id) && !waitingVendorProvider(item.id))
      .map((item) => ({
        // One that only makes media never joins the model runtime: its key is all it needs.
        id: item.id, name: pluginModelProviders.title(item.id, locale) ?? item.id, configured: item.configured,
        enabled: providerEnabled(item.id), custom: false, status: item.configured ? "connected" as const : "not_configured" as const,
        methods: [], capabilities: pluginModelProviders.capabilities(item.id), plugin: pluginModelProviders.info(item.id, locale)!,
      }));
    const directProviders = [...pluginProviders, ...native3DProviders.filter(([id]) => !retiredNative3D.includes(id)).map(([id, name, settings]) => ({
      id, name, enabled: providerEnabled(id), custom: false, configured: settings.get().configured,
      status: settings.get().configured ? "connected" as const : "not_configured" as const,
      methods: [{ type: "api_key" as const, label: `${name} API key` }],
      credentialType: "api_key" as const, capabilities: ["3d"] as const,
    })), ...(options.seedanceSettingsMigrated ? [] : SEEDANCE_PROVIDER_IDS).map((providerId) => {
      const definition = SEEDANCE_PROVIDERS[providerId];
      const configured = seedanceSettings.get(providerId).configured;
      return {
        id: definition.id,
        name: definition.name,
        configured,
        enabled: providerEnabled(providerId),
        custom: false,
        status: configured ? "connected" as const : "not_configured" as const,
        methods: [{ type: "api_key" as const, label: `${definition.name} API key` }],
        credentialType: "api_key" as const,
        capabilities: providerId === "volcengine-ark" ? ["image", "video"] as const : ["video"] as const,
      };
    }), ...(options.minimaxSettingsMigrated ? [] : MINIMAX_PROVIDER_IDS).map((providerId) => {
      const definition = MINIMAX_PROVIDERS[providerId];
      const configured = minimaxSettings.get(providerId).configured;
      return {
        id: definition.id,
        name: definition.name,
        configured,
        enabled: providerEnabled(providerId),
        custom: false,
        status: configured ? "connected" as const : "not_configured" as const,
        methods: [{ type: "api_key" as const, label: `${definition.name} API key` }],
        credentialType: "api_key" as const,
        capabilities: ["video"] as const,
      };
    }), ...(mediaMigrations.doubao ? [] : [{
      id: DOUBAO_SPEECH_PROVIDER_ID,
      name: DOUBAO_SPEECH_PROVIDER_NAME,
      configured: doubaoVoiceSettings.get().configured,
      enabled: providerEnabled(DOUBAO_SPEECH_PROVIDER_ID),
      custom: false,
      status: doubaoVoiceSettings.get().configured ? "connected" as const : "not_configured" as const,
      methods: [{ type: "api_key" as const, label: `${DOUBAO_SPEECH_PROVIDER_NAME} API key` }],
      credentialType: "api_key" as const,
      capabilities: ["audio"] as const,
    }]), ...(mediaMigrations.elevenlabs ? [] : [{
      id: "elevenlabs",
      name: ELEVENLABS_PROVIDER_NAME,
      configured: Boolean(elevenLabsSettings.key()),
      enabled: providerEnabled("elevenlabs"),
      custom: false,
      status: elevenLabsSettings.key() ? "connected" as const : "not_configured" as const,
      methods: [{ type: "api_key" as const, label: `${ELEVENLABS_PROVIDER_NAME} API key` }],
      credentialType: "api_key" as const,
      capabilities: ["audio"] as const,
    }])];
    // Cloud quota/catalog verification can take tens of seconds. Refresh it in
    // the background and serve the last known snapshot so opening Settings does
    // not wait on the cloud service.
    void cloudModels.refresh();
    const codex = codexImages.summarySnapshot(providerEnabled("codex-cli"));
    return [...providers, ...directProviders, codex, ...cloudModels.providersSnapshot(providerEnabled)].sort((left, right) => left.name.localeCompare(right.name));
  };
  app.get<{ Querystring: { locale?: string } }>("/settings/providers", (request) => providerSummaries(request.query.locale === "zh-CN" ? "zh-CN" : "en"));
  registerUsageRoutes(app, usageIndex, () => providerSummaries());
  registerDiagnosticsRoutes(app, {
    logDirectory: options.logDirectory,
    summary: async () => {
      const [providers, agents, installed, projectTypes] = await Promise.all([
        diagnosticSection(async () => (await providerSummaries()).filter((provider) => provider.configured)
          .map(({ id, enabled, custom, capabilities }) => ({ id, enabled: enabled !== false, custom: custom === true, capabilities }))),
        diagnosticSection(async () => (await agentRuntimes.statuses())
          .map(({ id, enabled, installed, version, auth }) => ({ id, enabled, installed, ...(version ? { version } : {}), auth: auth.status }))),
        diagnosticSection(async () => {
          await pluginServices.ready();
          return [
            ...[...new Set(pluginServices.index.entries().map((entry) => entry.id))].flatMap((id) => {
              const entry = pluginServices.index.get(id);
              return entry ? [{ id, version: entry.version, enabled: pluginServices.grants.plugin(id)?.enabled !== false, everyProject: pluginServices.onInEveryProject(id), ...(entry.manifest.beta ? { beta: true } : {}) }] : [];
            }),
          ];
        }),
        diagnosticSection(() => {
          const counts: Record<string, number> = {};
          for (const project of projects.list()) counts[project.type] = (counts[project.type] ?? 0) + 1;
          return counts;
        }),
      ]);
      return { providers, agents, plugins: installed, projects: projectTypes };
    },
  });
  app.post("/settings/models/providers/codex-cli/images/recheck", async () => codexImages.recheck(providerEnabled("codex-cli")));
  registerOpenAIImageRoutes(app, openAIImages, imageConnection, options.modelDiscoveryFetch);
  app.get("/settings/onboarding", async () => {
    if (!onboarding.initialized) {
      const existingSetup = projects.list().length > 0 || (await providerSummaries())
        .some((provider) => ("languageConfigured" in provider ? provider.languageConfigured ?? provider.configured : provider.configured) && provider.capabilities.some((capability) => capability === "language"));
      // Installations from before onboarding have no flag. Preserve their normal startup.
      await onboarding.initialize(existingSetup
        ? { status: "completed", step: "connect" }
        : { status: "pending", step: "welcome" });
    }
    return onboarding.get();
  });
  app.put<{ Body: UpdateOnboardingRequest }>("/settings/onboarding", {
    schema: { body: {
      type: "object", additionalProperties: false, required: ["status", "step"],
      properties: { status: { enum: ["pending", "completed", "skipped"] }, step: { enum: ["welcome", "connect"] } },
    } },
  }, async (request, reply) => {
    if (request.body.status === "completed") {
      const runtime = await getModelRuntime();
      const available = resolveModels(runtime, (await runtime.getAvailable()).filter((model) => providerEnabled(model.provider)))
        .filter((model) => providerModelSettings.isVisible(model));
      if (!available.length && !(await agentRuntimes.models()).models.length)
        return reply.code(409).send({ error: "Connect a language model before completing setup." });
    }
    return onboarding.update(request.body);
  });
  app.put<{ Body: { accessToken: string; userId: string } | null }>("/cloud/session", {
    schema: { body: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["accessToken", "userId"], properties: {
      accessToken: { type: "string", minLength: 1, maxLength: 16_384 }, userId: { type: "string", minLength: 1, maxLength: 128 },
    } }] } },
  }, async (request, reply) => {
    // Update identity immediately; cloud verification runs when catalogs are requested.
    cloudUserId = options.localDebug ? undefined : request.body?.userId;
    void cloudModels.setSession(options.localDebug ? null : request.body);
    return reply.code(204).send();
  });
  app.get("/cloud/quotas", async () => cloudModels.quotas());
  app.get("/cloud/jobs", async (_request, reply) => {
    try { return await cloudModels.jobs(); }
    catch (cause) { if (cause instanceof Model3DGenerationError) return reply.code(cause.statusCode).send({ error: cause.message }); throw cause; }
  });
  app.get<{ Params: { id: string } }>("/cloud/jobs/:id/result", async (request, reply) => {
    try { return reply.type("model/gltf-binary").send(await cloudModels.result(request.params.id)); }
    catch (cause) { if (cause instanceof Model3DGenerationError) return reply.code(cause.statusCode).send({ error: cause.message }); throw cause; }
  });

  registerProviderSettingsRoutes(app, {
    providerSummaries,
    providerModelSettings,
    catalogRefresh,
    getModelRuntime,
    projects,
    agents,
    modelDiscoveryFetch: options.modelDiscoveryFetch,
    native3DProviders,
    retiredNative3D,
    elevenlabsSettingsMigrated: mediaMigrations.elevenlabs,
    doubaoSettingsMigrated: mediaMigrations.doubao,
    openAIEndpoint,
    seedanceSettings,
    minimaxSettings,
    minimaxSettingsMigrated: options.minimaxSettingsMigrated,
    seedanceSettingsMigrated: options.seedanceSettingsMigrated,
    doubaoVoiceSettings,
    syncOpenAIEndpoint,
    openAIImages,
    doubaoSpeechProvider,
    providerEnabled,
    cloudModels,
    modelAuth,
    pluginModelProviders,
  });

  app.get("/audio-models/catalog", async () => providerAudio.catalog());
  // Kinds the agent doesn't generate. Setting a default model, or automatic, turns a kind back on.
  app.get("/media-models/off", async () => ({ usages: providerModelSettings.mediaGenerationOff() }));
  for (const usage of MEDIA_MODEL_USAGES) {
    app.put(`/media-models/${usage}/off`, async (_request, reply) => {
      await providerModelSettings.setMediaGenerationOff(usage);
      return reply.code(204).send();
    });
  }
  for (const kind of AUDIO_KINDS) {
    app.put<{ Body: AgentModelRef }>(`/audio-models/${kind}/default`, { schema: { body: modelRefSchema } }, async (request, reply) => {
      const selected = migratedMediaModel(request.body, kind, mediaMigrations);
      if (!(await providerAudio.catalog()).models.some((model) => model.provider === selected.provider && model.id === selected.id && model.capabilities.produces.includes(kind))) {
        return reply.code(400).send({ error: `Audio model is not available for ${kind.replace("-", " ")}` });
      }
      await providerModelSettings.setDefaultMediaModel(kind, selected);
      return reply.code(204).send();
    });
    app.delete(`/audio-models/${kind}/default`, async (_request, reply) => {
      await providerModelSettings.setDefaultMediaModel(kind);
      return reply.code(204).send();
    });
  }
  app.get("/settings/models/providers/elevenlabs", async () => elevenLabsSettings.get());
  app.put<{ Body: { apiKey: string } }>("/settings/models/providers/elevenlabs", {
    schema: { body: { type: "object", additionalProperties: false, minProperties: 1, properties: {
      apiKey: { type: "string", minLength: 1, maxLength: 10_000 },
    } } },
  }, async (request, reply) => {
    try {
      const result = await elevenLabsSettings.update(request.body);
      catalogRefresh.invalidate("elevenlabs");
      return result;
    } catch (cause) { return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) }); }
  });
  app.delete("/settings/models/providers/elevenlabs/credential", async (_request, reply) => {
    await elevenLabsSettings.clear();
    catalogRefresh.invalidate("elevenlabs");
    return reply.code(204).send();
  });
  app.get<{ Params: { provider: string }; Querystring: { search?: string; pageToken?: string } }>("/audio-providers/:provider/voices", {
    schema: { querystring: { type: "object", additionalProperties: false, properties: {
      search: { type: "string", maxLength: 200 },
      pageToken: { type: "string", minLength: 1, maxLength: 2_000 },
    } } },
  }, async (request, reply) => {
    try { return await providerAudio.voices(request.params.provider, request.query); }
    catch (cause) {
      if (cause instanceof AudioGenerationError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });
  for (const [path, usage, generator] of [
    ["image-models", "image", providerImages], ["video-models", "video", providerVideos], ["model3d-models", "3d", providerModels3D],
  ] as const) {
    app.get<{ Querystring: { locale?: string } }>(`/${path}/catalog`, async (request) => path === "image-models"
      ? providerImages.catalog(undefined, request.query.locale === "zh-CN" ? "zh-CN" : "en")
      : generator.catalog());
    app.put<{ Body: AgentModelRef }>(`/${path}/default`, { schema: { body: modelRefSchema } }, async (request, reply) => {
      const catalog = await generator.catalog();
      if (!catalog.models.some((model) => model.provider === request.body.provider && model.id === request.body.id)) return reply.code(400).send({ error: "Media model is not available" });
      await providerModelSettings.setDefaultMediaModel(usage, request.body);
      return reply.code(204).send();
    });
    app.delete(`/${path}/default`, async (_request, reply) => {
      await providerModelSettings.setDefaultMediaModel(usage);
      return reply.code(204).send();
    });
  }
  app.get("/model3d-operations", async () => providerModels3D.operationModels());
  app.get<{ Querystring: { provider?: string; id?: string; rigModel?: string; rigType?: string } }>("/model3d-animations", async (request, reply) => {
    const { provider, id, rigModel, rigType } = request.query;
    if ((provider && !id) || (!provider && id)) return reply.code(400).send({ error: "Specify provider and model ID together" });
    try {
      return await tools.animationActions(provider && id ? { provider, id } : undefined, {
        ...(rigModel ? { rigModel: rigModel as import("../shared/contracts.js").Model3DOptions["rigModel"] } : {}),
        ...(rigType ? { rigType: rigType as import("../shared/contracts.js").Model3DOptions["rigType"] } : {}),
      });
    } catch (cause) {
      if (cause instanceof ToolRunError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });
  app.get<{ Querystring: { provider: string; id: string } }>("/model3d-balance", { schema: { querystring: modelRefSchema } }, async (request, reply) => {
    try { return await providerModels3D.balance(request.query); }
    catch (cause) { if (cause instanceof Error && "statusCode" in cause) return reply.code(Number(cause.statusCode)).send({ error: cause.message }); throw cause; }
  });

  // The model a conversation with none of its own uses, in the picker's order:
  // the saved default, Pi's preferred model, then the first coding agent's.
  async function defaultPiModel(): Promise<RuntimeModel | undefined> {
    const runtime = await getModelRuntime();
    return preferredAgentModel(
      resolveModels(runtime, (await runtime.getAvailable()).filter((model) => providerEnabled(model.provider) && providerModelSettings.isVisible(model))),
      undefined,
      configuredDefaultModel(dataDirectory, piAgentDirectory),
    );
  }
  async function firstAgentModel(): Promise<AgentModelRef | undefined> {
    const first = (await agentRuntimes.models()).models[0];
    return first && { provider: first.provider, id: first.id };
  }
  /** Gives a conversation with no model the one a new conversation would start with, with its effort and account. */
  async function startConversationOnDefault(project: ProjectState, conversation: StoredConversation): Promise<AgentModelRef | undefined> {
    const defaults = agentRuntimes.settings.defaultModel();
    const native = defaults ? await agentRuntimes.model(defaults.model.provider, defaults.model.id) : undefined;
    const pi = native ? undefined : await defaultPiModel();
    const model = native ? defaults!.model : pi ? { provider: pi.provider, id: pi.id } : await firstAgentModel();
    if (!model) return undefined;
    conversations.setModel(project, conversation, model);
    if (pi) conversations.setReasoningLevel(project, conversation, effectiveReasoningLevel(pi, undefined, defaultReasoningLevel(dataDirectory, piAgentDirectory)));
    if (isAccountRuntimeId(model.provider)) conversations.setAccountProfile(project, conversation, model.provider, agentRuntimes.settings.get(model.provider).defaultProfileId ?? "system");
    if (native && defaults?.nativeReasoningLevel && native.nativeReasoningLevels?.includes(defaults.nativeReasoningLevel)) {
      conversations.setNativeReasoningLevel(project, conversation, model, defaults.nativeReasoningLevel);
    }
    return model;
  }

  app.post<{ Params: { projectId: string }; Body: CreateConversationRequest }>(
    "/projects/:projectId/conversations",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      // A new conversation may be created with no body at all, which a body schema would refuse.
      if (!isCreateConversationRequest(request.body)) {
        return reply.code(400).send({ error: "Invalid conversation request" });
      }
      const defaults = agentRuntimes.settings.defaultModel();
      const defaultModel = !request.body?.model && defaults ? await agentRuntimes.model(defaults.model.provider, defaults.model.id) : undefined;
      let requestedModel = request.body?.model ?? (defaultModel ? defaults?.model : undefined);
      const piModel = requestedModel ? undefined : await defaultPiModel();
      // With no Pi model the picker shows the first coding agent's, so start with that one too.
      if (!requestedModel && !piModel) requestedModel = await firstAgentModel();
      if (requestedModel && isAgentRuntimeId(requestedModel.provider)) {
        const agentModel = await agentRuntimes.model(requestedModel.provider, requestedModel.id);
        if (!agentModel) return reply.code(400).send({ error: "Model is not available" });
        if (request.body?.reasoningLevel !== undefined) return reply.code(400).send({ error: "Use nativeReasoningLevel for a coding agent's model" });
        const matchingDefaults = defaults?.model.provider === agentModel.provider && defaults.model.id === agentModel.id;
        const nativeLevel = request.body?.nativeReasoningLevel ?? (matchingDefaults ? defaults?.nativeReasoningLevel : undefined);
        if (nativeLevel && !agentModel.nativeReasoningLevels?.includes(nativeLevel)) {
          return reply.code(400).send({ error: "Reasoning level is not available for this model" });
        }
        const conversation = await conversations.create(project, { provider: agentModel.provider, id: agentModel.id });
        if (isAccountRuntimeId(agentModel.provider)) conversations.setAccountProfile(project, conversation, agentModel.provider, agentRuntimes.settings.get(agentModel.provider).defaultProfileId ?? "system");
        if (nativeLevel) conversations.setNativeReasoningLevel(project, conversation, agentModel, nativeLevel);
        return reply.code(201).send(conversation.summary);
      }
      if (request.body?.nativeReasoningLevel !== undefined) return reply.code(400).send({ error: "Native reasoning is only available for coding agents" });
      let selectedModel: RuntimeModel | undefined;
      if (requestedModel) {
        selectedModel = await availableModel(requestedModel.provider, requestedModel.id);
      } else {
        selectedModel = piModel;
      }
      if (requestedModel && !selectedModel) {
        return reply.code(400).send({ error: "Model is not available" });
      }
      if (request.body?.reasoningLevel && selectedModel && !supportedReasoningLevels(selectedModel).includes(request.body.reasoningLevel)) {
        return reply.code(400).send({ error: "Reasoning level is not available for this model" });
      }
      const model = selectedModel ? { provider: selectedModel.provider, id: selectedModel.id } : undefined;
      const reasoningLevel = request.body?.reasoningLevel ?? (!requestedModel && selectedModel
        ? effectiveReasoningLevel(selectedModel, undefined, defaultReasoningLevel(dataDirectory, piAgentDirectory))
        : undefined);
      const conversation = await conversations.create(project, model, reasoningLevel);
      return reply.code(201).send(conversation.summary);
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string }; Body: { entryId: string } }>(
    "/projects/:projectId/conversations/:conversationId/branch",
    { schema: { body: { type: "object", additionalProperties: false, required: ["entryId"], properties: { entryId: { type: "string", minLength: 1, maxLength: 128 } } } } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      try {
        const branched = await conversations.branch(project, conversation, request.body.entryId);
        return reply.code(201).send(branched.summary);
      } catch (cause) {
        return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  app.get<{ Params: { projectId: string; imageId: string } }>("/projects/:projectId/conversation-images/:imageId", async (request, reply) => {
    if (!projects.get(request.params.projectId)) return reply.code(404).send({ error: "Project not found" });
    const image = await conversationImages.read(request.params.projectId, request.params.imageId);
    if (!image) return reply.code(404).send({ error: "Image not found" });
    return reply.header("content-type", image.mediaType)
      .header("cache-control", "private, max-age=86400, immutable").send(image.data);
  });

  app.get<{ Params: { projectId: string; conversationId: string }; Querystring: { reset?: string } }>(
    "/projects/:projectId/conversations/:conversationId",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      const modelRef = await conversations.model(project, conversation);
      const agentRuntime = modelRef && isAgentRuntimeId(modelRef.provider) ? modelRef.provider : undefined;
      const accountProfiles = await conversations.accountProfiles(project, conversation);
      const runtime = modelRef && !agentRuntime ? await getModelRuntime() : undefined;
      const model = runtime && modelRef ? resolveModel(runtime, runtime.getModel(modelRef.provider, modelRef.id)) : undefined;
      // Conversation settings already include the selected model and effort.
      // Only use capabilities here if discovery has a catalog for this account.
      const agentModel = agentRuntime && modelRef
        ? agentRuntimes.cachedModel(agentRuntime, modelRef.id, isAccountRuntimeId(agentRuntime) ? accountProfiles[agentRuntime] ?? "system" : undefined)
        : undefined;
      const storedLevel = model ? await conversations.reasoningLevel(project, conversation) : undefined;
      const fallbackLevel = defaultReasoningLevel(project.workspacePath, piAgentDirectory);
      const nativeStoredLevel = agentRuntime && modelRef ? await conversations.nativeReasoningLevel(project, conversation, modelRef) : undefined;
      // Slow discovery must not erase a persisted choice in the initial UI state.
      const nativeLevel = agentModel ? nativeEffort(agentModel, nativeStoredLevel) : nativeStoredLevel;
      // Like the effort, a stored fast mode shows while discovery is still pending.
      const fastMode = agentRuntime && modelRef && (!agentModel || agentModel.fastMode)
        ? await conversations.nativeFastMode(project, conversation, modelRef)
        : false;
      const settings = {
        ...(Object.values(accountProfiles).some((id) => id !== "system") ? { accountProfiles } : {}),
        ...(modelRef ? { model: modelRef } : {}),
        ...(model ? { reasoningLevel: effectiveReasoningLevel(model, storedLevel, fallbackLevel) } : {}),
        ...(nativeLevel ? { nativeReasoningLevel: nativeLevel } : {}),
        ...(fastMode ? { fastMode: true } : {}),
      };
      // Cache reads revalidate after earlier readers settle. Retry only when a
      // run or a delayed turn end changed during this read, so the response's
      // event cursor cannot skip checkpoint metadata missing from its branch.
      let branch: SessionEntry[];
      let run = agents.activeStart(project.id, conversation.summary.id);
      let ends = agents.turnEndsRecorded(project.id, conversation.summary.id);
      for (;;) {
        branch = (await conversations.view(project, conversation)).getBranch();
        const now = agents.activeStart(project.id, conversation.summary.id);
        const endsNow = agents.turnEndsRecorded(project.id, conversation.summary.id);
        if ((!run || run.id === now?.id) && ends === endsNow) break;
        run = now;
        ends = endsNow;
      }
      // Capture live state and its cursor together after all asynchronous reads.
      const currentRun = agents.activeStart(project.id, conversation.summary.id);
      const activeItems = agents.activeItems(project.id, conversation.summary.id);
      // The end of an earlier turn is kept whatever its time: it is written when a run is over, in the very
      // millisecond in which a message that waited for that starts the next run.
      const before = (entry: SessionEntry) => !currentRun || entry.timestamp < currentRun.timestamp || (entry.type === "custom" && (entry.customType === TURN_END_ENTRY || entry.customType === CHECKPOINT_UNDONE_ENTRY));
      const loadedItems = [
        ...conversationItems(branch.filter(before), !currentRun, await checkpoints.cleared(project)),
        // A reset must be a complete snapshot. Replaying from the active turn's
        // start is unsafe once a chat produces more events than the replay buffer.
        ...(currentRun ? activeItems : []),
      ].map((item) => conversationImages.item(project.id, item));
      return {
        conversation: conversation.summary,
        agent: agents.agentState(conversation),
        settings,
        turns: groupThreadItems(
          conversation.summary.id,
          loadedItems,
          agents.activeTurnId(project.id, conversation.summary.id),
        ),
        cursor: events.cursor(),
        eventEpoch: notices.epoch,
        pendingPrompts: agents.pendingPrompts(project.id, conversation.summary.id).map((prompt) => ({
          ...prompt, images: prompt.images.map((image) => conversationImages.project(project.id, image)),
        })),
        scheduledMessages: scheduledMessages.list(project.id, conversation.summary.id),
        nativeActivity: agents.nativeActivity(project.id, conversation.summary.id),
      } satisfies ConversationDetail;
    },
  );

  app.put<{ Params: { projectId: string; conversationId: string }; Body: { runtime: string; profileId: string } }>(
    "/projects/:projectId/conversations/:conversationId/account-profile",
    { schema: { body: { type: "object", additionalProperties: false, required: ["runtime", "profileId"], properties: { runtime: { enum: ACCOUNT_RUNTIME_IDS }, profileId: { type: "string", minLength: 1, maxLength: 80 } } } } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      const { runtime, profileId } = request.body;
      if (!isAccountRuntimeId(runtime) || !agentRuntimes.settings.profiles(runtime).some((profile) => profile.id === profileId)) return reply.code(400).send({ error: "Account configuration not found" });
      // Choosing the current account keeps its native context.
      if (await conversations.accountProfileId(project, conversation, runtime) === profileId) return { runtime, profileId };
      // Another account may not offer the chat's model; move to one it does rather than fail the next message.
      const modelRef = await conversations.model(project, conversation);
      const offered = modelRef?.provider === runtime ? await agentRuntimes.offeredModels(runtime, profileId) : undefined;
      const preferred = agentRuntimes.settings.defaultModel()?.model;
      const model = offered && !offered.some((candidate) => candidate.id === modelRef!.id)
        ? offered.find((candidate) => preferred?.provider === runtime && candidate.id === preferred.id) ?? offered[0]
        : undefined;
      const replacement = model && { model, ref: { provider: runtime, id: model.id } satisfies AgentModelRef };
      try {
        await agents.replaceSession(project.id, conversation.summary.id, () => {
          if (replacement) conversations.setModel(project, conversation, replacement.ref);
          conversations.setAccountProfile(project, conversation, runtime, profileId);
        });
        if (!replacement) return { runtime, profileId };
        if (conversation.summary.messageCount > 0) {
          const itemId = randomUUID();
          events.publish(project.id, "conversation.model.changed", {
            item: { id: itemId, turnId: itemId, type: "modelChange", model: replacement.ref, name: replacement.model.name },
          }, { conversationId: conversation.summary.id, turnId: itemId });
        }
        const effort = nativeEffort(replacement.model, await conversations.nativeReasoningLevel(project, conversation, replacement.ref));
        return { runtime, profileId, model: replacement.ref, ...(effort ? { nativeReasoningLevel: effort } : {}), ...await conversationFastMode(project, conversation, replacement.model) };
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  app.get<{ Params: { projectId: string; conversationId: string }; Querystring: { locale?: string } }>(
    "/projects/:projectId/conversations/:conversationId/capabilities",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      const [plugins, skills] = await Promise.all([
        mentionablePlugins(request.query.locale, project),
        agents.skills(project, conversation),
      ]);
      return { plugins, skills } satisfies ConversationCapabilities;
    },
  );

  app.patch<{ Params: { projectId: string; conversationId: string }; Body: RenameConversationRequest }>(
    "/projects/:projectId/conversations/:conversationId",
    { schema: renameConversationSchema },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      try {
        const conversation = await conversations.rename(project, request.params.conversationId, request.body.title);
        if (conversation) publishConversationRenamed(conversation);
        return conversation ?? reply.code(404).send({ error: "Conversation not found" });
      } catch (cause) {
        return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/conversations/archived", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return conversations.archived(project);
  });

  app.post<{ Params: { projectId: string; conversationId: string } }>(
    "/projects/:projectId/conversations/:conversationId/archive",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const { conversationId } = request.params;
      if (!await conversations.get(project, conversationId)) return reply.code(404).send({ error: "Conversation not found" });
      let busy = true;
      try {
        await agents.release(project.id, conversationId, async () => {
          busy = false;
          await conversations.archive(project, conversationId);
        });
      } catch (cause) {
        if (!busy) throw cause;
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string } }>(
    "/projects/:projectId/conversations/:conversationId/unarchive",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      return await conversations.unarchive(project, request.params.conversationId) ?? reply.code(404).send({ error: "Conversation not found" });
    },
  );

  app.delete<{ Params: { projectId: string; conversationId: string } }>(
    "/projects/:projectId/conversations/archived/:conversationId",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      if (!await conversations.deleteArchived(project, request.params.conversationId)) return reply.code(404).send({ error: "Conversation not found" });
      return reply.code(204).send();
    },
  );

  app.put<{ Params: { projectId: string; conversationId: string }; Body: SetConversationModelRequest }>(
    "/projects/:projectId/conversations/:conversationId/model",
    { schema: setConversationModelSchema },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      return changeConversationModel(project, conversation, request.body).catch((cause: unknown) => reply.code((cause as { statusCode?: number }).statusCode ?? 409).send({ error: cause instanceof Error ? cause.message : String(cause) }));
    },
  );

  app.put<{ Params: { projectId: string; conversationId: string }; Body: SetConversationReasoningRequest }>(
    "/projects/:projectId/conversations/:conversationId/reasoning",
    { schema: setConversationReasoningSchema },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      return changeConversationReasoning(project, conversation, request.body.level).catch((cause: unknown) => reply.code((cause as { statusCode?: number }).statusCode ?? 409).send({ error: cause instanceof Error ? cause.message : String(cause) }));
    },
  );

  app.put<{ Params: { projectId: string; conversationId: string }; Body: SetConversationFastModeRequest }>(
    "/projects/:projectId/conversations/:conversationId/fast-mode",
    { schema: setConversationFastModeSchema },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      return changeConversationFastMode(project, conversation, request.body.enabled).catch((cause: unknown) => reply.code((cause as { statusCode?: number }).statusCode ?? 409).send({ error: cause instanceof Error ? cause.message : String(cause) }));
    },
  );

  app.post<{ Params: { projectId: string }; Body: ProjectRunSettings }>("/projects/:projectId/preview/inspect", { schema: runSettingsSchema }, async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try { validatePreviewSettings(request.body); } catch (cause) { return reply.code(400).send({ error: (cause as Error).message }); }
    return inspectPreviewConfiguration({ ...project, ...request.body, packageManager: request.body.packageManager });
  });
  app.delete<{ Params: { projectId: string } }>("/projects/:projectId/preview", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    await previews.stop(project);
    return { preview: project.preview };
  });
  app.put<{ Params: { projectId: string; leaseId: string }; Body: { automatic?: boolean; paused?: boolean } }>(
    "/projects/:projectId/preview/leases/:leaseId",
    { schema: { params: { type: "object", required: ["projectId", "leaseId"], properties: { projectId: { type: "string" }, leaseId: { type: "string", pattern: "^[a-zA-Z0-9-]{1,100}$" } } }, body: { type: "object", additionalProperties: false, properties: { automatic: { type: "boolean" }, paused: { type: "boolean" } } } } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      previews.acquire(project, `editor:${request.params.leaseId}`, request.body.automatic, request.body.paused);
      return { preview: project.preview };
    },
  );
  // Picking turns the preview's next click into a `preview.picked` event instead of game input.
  app.put<{ Params: { projectId: string }; Body: { client: string; active: boolean } }>(
    "/projects/:projectId/preview/picking",
    { schema: { body: { type: "object", additionalProperties: false, required: ["client", "active"], properties: { client: { type: "string", pattern: "^[a-zA-Z0-9-]{1,100}$" }, active: { type: "boolean" } } } } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      if (!previews.setPicking(project, request.body.client, request.body.active) && request.body.active)
        return reply.code(409).send({ error: "The preview is not running" });
      return reply.code(204).send();
    },
  );
  // A gamepad map presses keys in the person's pages of the game; null turns it off.
  app.put<{ Params: { projectId: string }; Body: { map: unknown } }>(
    "/projects/:projectId/preview/input-map",
    { schema: { body: { type: "object", additionalProperties: false, required: ["map"], properties: { map: {} } } }, bodyLimit: 16 * 1024 },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const { map } = request.body;
      if (map !== null && !isGamepadKeyMap(map)) return reply.code(400).send({ error: "Invalid input map" });
      previews.setInputMap(project, map ?? undefined);
      return reply.code(204).send();
    },
  );
  app.get<{ Params: { projectId: string } }>("/projects/:projectId/tuning", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    return gameTuning.state(project);
  });
  // Changes reach the game at once and stay drafts until saved; null goes back to what is saved. A value of
  // the wrong type is dropped against the file's entry, which knows the type.
  app.put<{ Params: { projectId: string }; Body: { values: Record<string, GameTuningScalar | null> } }>(
    "/projects/:projectId/tuning/draft",
    { schema: { body: { type: "object", additionalProperties: false, required: ["values"], properties: { values: { type: "object", maxProperties: 100 } } } } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      return gameTuning.setDraft(project, request.body.values);
    },
  );
  app.post<{ Params: { projectId: string } }>("/projects/:projectId/tuning/save", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try {
      // Its own undoable change, kept with the changes plugins make outside a turn.
      const { change } = await gameTuning.save(project, (operation) => pluginWrites.run(project, { plugin: "ohmygame/tuning", action: "tuning:save", title: "Save tuning values", inPlace: true }, operation));
      return { state: await gameTuning.state(project), ...(change ? { changeId: change.id } : {}) };
    } catch (cause) {
      if (cause instanceof GameTuningError) return reply.code(409).send({ error: cause.message });
      return pluginChangeReply(reply, cause);
    }
  });
  app.delete<{ Params: { projectId: string; leaseId: string } }>("/projects/:projectId/preview/leases/:leaseId", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    previews.release(project, `editor:${request.params.leaseId}`);
    return reply.code(204).send();
  });

  app.post<{ Params: { projectId: string }; Querystring: { reuse?: string; reinstall?: string; background?: string } }>("/projects/:projectId/preview", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    // What the app asks for itself, as a thumbnail, never starts a project from elsewhere for the person.
    const background = request.query.background === "1";
    if (background && !projectEngaged(project)) return reply.code(409).send({ error: "This project came from elsewhere and runs only once the person starts it.", code: "PROJECT_NOT_STARTED" });
    const reuse = request.query.reuse === "1";
    // A plugin-built game plays its web version.
    if (reuse && !isWebRuntimeProjectType(project.type) && !buildsWebPreview(project)) return reply.code(409).send({ error: "Play requires a Web Game or General Game project." });
    try {
      if (!background) await engageProject(project);
      await restoreLocalMultiplayer(project);
      const url = await (reuse ? previews.ensureStarted(project) : previews.start(project, request.query.reinstall === "1"));
      return { url, title: project.name };
    } catch (cause) {
      if (cause instanceof PreviewCancelledError) return reply.code(409).send({ error: cause.message, code: "PREVIEW_CANCELLED" });
      if (cause instanceof ProjectWorkspaceError) return reply.code(409).send({ error: cause.message });
      return reply.code(503).send({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  });

  app.post<{ Params: { projectId: string }; Querystring: { batchId: string; name: string; relativePath?: string }; Body: AsyncIterable<Buffer | string> }>(
    "/projects/:projectId/attachments",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          required: ["batchId", "name"],
          properties: {
            batchId: { type: "string", pattern: "^[a-fA-F0-9-]{36}$" },
            name: { type: "string", minLength: 1, maxLength: 255 },
            relativePath: { type: "string", minLength: 1, maxLength: 1_000 },
          },
        },
      },
    },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      try {
        return reply.code(201).send(await attachments.store(project, {
          batchId: request.query.batchId,
          name: request.query.name,
          relativePath: request.query.relativePath,
          contents: request.body,
        }));
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause);
        return reply.code(cause instanceof AgentAttachmentError ? cause.statusCode : 500).send({ error });
      }
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string }; Querystring: { locale?: string }; Body: PromptRequest }>(
    "/projects/:projectId/conversations/:conversationId/turns",
    { schema: promptSchema, bodyLimit: Number.MAX_SAFE_INTEGER },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      let selectedModel = await conversations.model(project, conversation);
      if (selectedModel && !modelProviderEnabled(selectedModel.provider)) return reply.code(409).send({ error: "The selected provider is disabled. Enable it in Settings to continue." });
      // A request to save a Skill says what to do by itself.
      if (!request.body?.prompt?.trim() && !request.body?.images?.length && !request.body?.attachments?.length
        && !request.body?.contexts?.some((context) => context.kind === "skill-request")) return reply.code(400).send({ error: "Prompt or attachment is required" });
      // A conversation started before any model was available runs on the one its picker shows now.
      if (!selectedModel && !agents.sessionRuntime(project.id, conversation.summary.id)) selectedModel = await startConversationOnDefault(project, conversation);
      let mentions;
      try {
        mentions = await validateMentions(request.body.mentions ?? []);
        if (mentions.some((mention) => !hasPluginMentionToken(request.body.prompt, mention))) {
          return reply.code(400).send({ error: "Plugin mention is missing from the prompt" });
        }
      } catch (cause) {
        return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
      if (mentions.length) {
        // A mentioned plugin is turned on first; the composer does that when it is picked.
        const resolved = await pluginServices.resolve(project.workspacePath).catch(() => undefined);
        const off = mentions.find((mention) => !(resolved?.ok && resolved.plugins.some((plugin) => plugin.id === `${mention.marketplaceId}/${mention.name}` && plugin.status === "active")));
        if (off) return reply.code(409).send({ error: `Turn ${off.displayName} on in this project first` });
      }
      // A plugin type can hold prompts back until its project is set up, such as signed in and bound.
      if (project.pluginType) {
        const ready = await pluginServices.projectReady(project.workspacePath, project.pluginType.id, request.query.locale === "zh-CN" ? "zh-CN" : "en");
        if (!ready.ready) return reply.code(409).send({ error: ready.message ?? "Finish setting up this project in its panel first", code: "project-not-ready", panel: ready.panel });
      }
      let references;
      try {
        references = await Promise.all((request.body.references ?? []).map(async (reference) => ({
          type: reference.type,
          path: await validateWorkspaceFile(project.workspacePath, reference.path),
        })));
      } catch (cause) {
        if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
        throw cause;
      }
      const contexts = (request.body.contexts ?? []).filter((context) => context.kind !== "design-document");
      if (request.body.contexts?.some((context) => context.kind === "design-document")) {
        try {
          const documentPath = references.find((reference) => /^canvas\/documents\/[a-zA-Z0-9_-]{1,100}\.md$/.test(reference.path))?.path;
          const detail = await canvasStore.read(project.id, documentPath?.split("/").at(-1)?.slice(0, -3));
          if (!detail) throw new CanvasError("This project does not have a game design document yet", 404);
          contexts.push(gameDesignReference(detail));
          const source = `canvas/documents/${detail.document.id}.md`;
          if (!references.some((reference) => reference.path === source)) references.push({ type: "workspace-file", path: source });
        } catch (cause) {
          return reply.code(cause instanceof CanvasError ? cause.statusCode : 500).send({ error: cause instanceof Error ? cause.message : String(cause) });
        }
      }
      let resolvedAttachments;
      try {
        resolvedAttachments = await Promise.all((request.body.attachments ?? []).map((attachment) => attachments.resolve(project, attachment)));
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause);
        return reply.code(cause instanceof AgentAttachmentError ? cause.statusCode : 400).send({ error });
      }
      let attachmentImages: PromptImage[];
      try {
        attachmentImages = (await Promise.all(resolvedAttachments.map((attachment) => attachments.promptImage(attachment))))
          .flatMap((image) => image ? [image] : []);
      } catch (cause) {
        return reply.code(400).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
      try {
        await Promise.all([...(request.body.images ?? []), ...attachmentImages].map((image, index) => (
          addConversationImageToProject(projects, project.id, image, index)
        )));
      } catch (cause) {
        const statusCode = cause instanceof ProjectAssetError ? cause.statusCode : 400;
        return reply.code(statusCode).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
      await projects.touch(project.id);
      // A message is the person working in the project, so one from elsewhere may now run.
      // Recorded first, so this turn's session already has the plugins the project carries.
      const engaged = await engageProject(project);
      let turn;
      try {
        // Another chat may have finished inference while its final checkpoint is still closing.
        await agents.turnsClosed(project.id);
        turn = agents.prompt(
          project,
          conversation,
          request.body.prompt,
          references,
          [...(request.body.images ?? []), ...attachmentImages],
          request.body.mode ?? "normal",
          mentions,
          undefined,
          `${attachments.promptContext(project, resolvedAttachments)}${promptContextBlock(contexts)}`,
          attachments.conversationAttachments(resolvedAttachments),
        );
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
      if (engaged) void previews.automatic(project).catch(() => {});
      try {
        await attachments.claim(project, resolvedAttachments);
      } catch (cause) {
        request.log.warn({ err: cause }, "failed to retain agent attachments");
      }
      if (turn.queued) {
        try {
          await turn.result;
        } catch (cause) {
          return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
        }
      }
      const titled = conversations.setInitialTitle(project, conversation.summary.id, request.body.prompt);
      if (titled) publishConversationRenamed(titled);
      const namingPrompt = mentions.reduce((prompt, mention) => prompt.replaceAll(pluginMentionToken(mention), " "), request.body.prompt);
      projectNaming.start(project, namingPrompt, selectedModel);
      return reply.code(202).send({ turnId: turn.turnId, queued: turn.queued });
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string }; Body: ScheduleMessageRequest }>(
    "/projects/:projectId/conversations/:conversationId/scheduled-messages",
    { schema: { body: { type: "object", additionalProperties: false, required: ["prompt", "at"], properties: { prompt: { type: "string", pattern: "\\S" }, at: { type: "integer", minimum: 0, maximum: 8_640_000_000_000_000 } } } } },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      if (!await conversations.get(project, request.params.conversationId)) return reply.code(404).send({ error: "Conversation not found" });
      scheduledMessages.add(project.id, request.params.conversationId, request.body.prompt, request.body.at);
      return reply.code(204).send();
    },
  );

  app.delete<{ Params: { projectId: string; conversationId: string; messageId: string } }>(
    "/projects/:projectId/conversations/:conversationId/scheduled-messages/:messageId",
    async (request, reply) => {
      const { projectId, conversationId, messageId } = request.params;
      if (!scheduledMessages.remove(projectId, conversationId, messageId)) return reply.code(404).send({ error: "Scheduled message not found" });
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string } }>(
    "/projects/:projectId/conversations/:conversationId/limit-resume/skip",
    async (request, reply) => {
      limitContinuations.skip(request.params.projectId, request.params.conversationId);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string }; Body: { instructions?: string } }>(
    "/projects/:projectId/conversations/:conversationId/compact",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: { instructions: { type: "string", maxLength: 4_000 } },
        },
      },
    },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      const selectedModel = await conversations.model(project, conversation);
      if (selectedModel && !modelProviderEnabled(selectedModel.provider)) return reply.code(409).send({ error: "The selected provider is disabled. Enable it in Settings to continue." });
      try {
        const turn = await agents.compact(project, conversation, request.body?.instructions?.trim() || undefined);
        await turn.result;
        return reply.code(204).send();
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  // What the conversation's agent is told. For OhMyGame's agent, the system
  // prompt and tools as its model last received them, read from the
  // transcript without loading a session; a coding agent's own instructions
  // are its own, so only what OhMyGame adds is shown.
  app.get<{ Params: { projectId: string; conversationId: string } }>(
    "/projects/:projectId/conversations/:conversationId/instructions",
    async (request, reply): Promise<ConversationInstructions | undefined> => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      const provider = (await conversations.model(project, conversation))?.provider;
      if (isAgentRuntimeId(provider)) {
        const text = nativeAgentInstructions(appendSystemPromptForProject({ ...project, pluginInstructions: await pluginServices.instructions(project.workspacePath), userInstructions: await agentInstructions.get() }).join("\n\n"));
        return { kind: "coding-agent", runtime: provider, text };
      }
      const instructions = conversationInstructions((await conversations.view(project, conversation)).buildSessionContext().messages);
      // A restore's notice joins each request's system prompt without entering the transcript.
      const notice = instructions.started ? await readWorkspaceNotice(project).catch(() => undefined) : undefined;
      return notice ? { ...instructions, sections: [...instructions.sections, { name: "restore_notice", text: notice }] } : instructions;
    },
  );

  app.get<{ Params: { projectId: string; conversationId: string }; Querystring: { passive?: string } }>(
    "/projects/:projectId/conversations/:conversationId/context-usage",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      try {
        const model = await conversations.model(project, conversation);
        const provider = model?.provider;
        const native = isAgentRuntimeId(provider);
        // Displaying native usage must not create a session or probe the
        // selected account; the composer's status line never loads a session.
        const usage = await agents.contextUsage(project, conversation, { loadSession: !native && request.query.passive !== "1" });
        const limits = native ? agentRuntimes.cachedLimits(provider, isAccountRuntimeId(provider) ? await conversations.accountProfileId(project, conversation, provider) : undefined) : undefined;
        const { contextTokens, ...lastResponse } = await conversations.lastResponse(project, conversation) ?? {};
        // Without a session, the latest response tells how full the context is.
        const contextWindow = !usage && contextTokens && model && !native ? (await availableModel(model.provider, model.id))?.contextWindow : undefined;
        const estimated = contextWindow ? { tokens: contextTokens!, contextWindow, percent: (contextTokens! / contextWindow) * 100 } : undefined;
        const base: AgentContextUsage | undefined = usage ?? estimated ?? (limits?.length || "outputTokens" in lastResponse ? { tokens: null, contextWindow: 0, percent: null } : undefined);
        const limitResume = await limitContinuations.status(project.id, conversation.summary.id);
        return { contextUsage: base && { ...base, ...(limits?.length && !base.limits ? { limits } : {}), ...(limitResume ? { limitResume } : {}), ...("outputTokens" in lastResponse ? { lastResponse } : {}) } };
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string; requestId: string } }>(
    "/projects/:projectId/conversations/:conversationId/questionnaire/:requestId/hold",
    async (request, reply) => {
      try {
        agents.holdQuestionnaire(request.params.projectId, request.params.conversationId, request.params.requestId);
        return reply.code(204).send();
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string }; Body: AnswerQuestionnaireRequest }>(
    "/projects/:projectId/conversations/:conversationId/questionnaire",
    { schema: answerQuestionnaireSchema },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      try {
        await agents.answerQuestionnaire(
          project.id,
          conversation.summary.id,
          request.body.requestId,
          request.body.answers,
          request.body.cancelled,
        );
        return reply.code(204).send();
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string; requestId: string }; Body: AnswerApprovalRequest }>(
    "/projects/:projectId/conversations/:conversationId/approvals/:requestId",
    { schema: answerApprovalSchema },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      try {
        agents.answerApproval(project.id, conversation.summary.id, request.params.requestId, request.body.decision);
        return reply.code(204).send();
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string; taskId: string } }>(
    "/projects/:projectId/conversations/:conversationId/native-tasks/:taskId/cancel",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      try {
        await agents.cancelNativeTask(project.id, conversation.summary.id, request.params.taskId);
        return reply.code(204).send();
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  registerAgentRuntimeRoutes(app, { agentRuntimes, projects, agents });

  app.post(AGENT_RUNTIME_BRIDGE_PATH, { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    const answer = await agentRuntimes.handleBridgeRequest(request.headers.authorization, request.body);
    if (answer.body === undefined) return reply.code(answer.status).send();
    return reply.code(answer.status).type("application/json").send(answer.body);
  });
  // Streamable HTTP clients may open an event stream; this server has nothing to push.
  app.get(AGENT_RUNTIME_BRIDGE_PATH, async (_request, reply) => reply.code(405).header("allow", "POST").send());
  app.delete(AGENT_RUNTIME_BRIDGE_PATH, async (_request, reply) => reply.code(405).header("allow", "POST").send());

  app.post(EXTERNAL_MCP_PATH, { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    // A client that disconnects stops its quick tools; generation jobs keep running.
    const abort = new AbortController();
    reply.raw.once("close", () => { if (!reply.raw.writableFinished) abort.abort(); });
    const answer = await externalMcp.handle({
      authorization: request.headers.authorization,
      sessionId: firstHeader(request.headers["mcp-session-id"]),
      roots: firstHeader(request.headers[EXTERNAL_MCP_ROOTS_HEADER]),
      body: request.body,
      signal: abort.signal,
    });
    reply.code(answer.status).headers(answer.headers ?? {});
    return answer.body === undefined ? reply.send() : reply.type("application/json").send(answer.body);
  });
  // Nothing is pushed to external agents, so there is no event stream to open.
  app.get(EXTERNAL_MCP_PATH, async (_request, reply) => reply.code(405).header("allow", "POST, DELETE").send());
  app.delete(EXTERNAL_MCP_PATH, async (request, reply) =>
    reply.code(await externalMcp.end(request.headers.authorization, firstHeader(request.headers["mcp-session-id"]))).send());

  app.post<{ Params: { projectId: string; conversationId: string }; Body: ReviseLastPromptRequest }>(
    "/projects/:projectId/conversations/:conversationId/revise-last",
    { schema: reviseLastPromptSchema },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      const selectedModel = await conversations.model(project, conversation);
      if (selectedModel && !modelProviderEnabled(selectedModel.provider)) return reply.code(409).send({ error: "The selected provider is disabled. Enable it in Settings to continue." });
      if (!request.body.prompt.trim()) return reply.code(400).send({ error: "Prompt is required" });
      try {
        const turn = await agents.reviseLast(project, conversation, request.body.prompt, async (reference) => ({
          type: reference.type,
          path: await validateWorkspaceFile(project.workspacePath, reference.path),
        }), request.body.mode);
        await projects.touch(project.id);
        return reply.code(202).send({ turnId: turn.turnId, queued: false });
      } catch (cause) {
        if (cause instanceof WorkspaceError) return reply.code(400).send({ error: cause.message });
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
  );

  app.delete<{ Params: { projectId: string; conversationId: string; turnId: string } }>(
    "/projects/:projectId/conversations/:conversationId/queue/:turnId",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      try {
        if (!(await agents.removePending(project.id, conversation.summary.id, request.params.turnId))) {
          return reply.code(409).send({ error: "Queued message has already started" });
        }
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string; turnId: string } }>(
    "/projects/:projectId/conversations/:conversationId/queue/:turnId/steer",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      try {
        if (!(await agents.steerPending(project.id, conversation.summary.id, request.params.turnId))) {
          return reply.code(409).send({ error: "Queued message has already started" });
        }
      } catch (cause) {
        return reply.code(409).send({ error: cause instanceof Error ? cause.message : String(cause) });
      }
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { projectId: string; conversationId: string; turnId: string } }>(
    "/projects/:projectId/conversations/:conversationId/turns/:turnId/cancel",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const conversation = await conversations.get(project, request.params.conversationId);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      await agents.cancel(project.id, conversation.summary.id, request.params.turnId);
      return reply.code(202).send({ accepted: true });
    },
  );

  app.post<{ Params: { projectId: string }; Body: PublishProjectRequest }>(
    "/projects/:projectId/publish",
    { schema: publishProjectSchema },
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project) return reply.code(404).send({ error: "Project not found" });
      if (project.pluginType?.preview === "native") return reply.code(409).send({ error: "This project runs outside OhMyGame. Follow its plugin's publishing workflow." });
      if (!localPublisher && request.body.accessToken === LOCAL_DEBUG_ACCESS_TOKEN) {
        return reply.code(401).send({ error: "Local debug sign-in is unavailable outside local development" });
      }
      if (agents.isProjectBusy(project.id)) {
        return reply.code(409).send({ error: "Wait for the agent to finish before publishing" });
      }
      if (publishing.has(project.id)) return reply.code(409).send({ error: "Project is already being published" });
      if (building.has(project.id)) return reply.code(409).send({ error: "Wait for the web build to finish before publishing" });
      publishing.add(project.id);
      events.publish(project.id, "publish.started", {});
      const build = startBuild(project, "publish");
      try {
        const localDebug = localPublisher && request.body.accessToken === LOCAL_DEBUG_ACCESS_TOKEN;
        if (localDebug) await restoreLocalMultiplayer(project);
        const cover = await projects.cover(project.id);
        // The game is built and checked first, then packaged once its record exists, so a
        // published build can name the game for cloud saves.
        const prepared = localDebug ? undefined : await artifacts.prepare(project, cover, request.body.multiplayer);
        let archive: GameArchive | undefined;
        const result = await publisher.publish(
          project,
          async (gameId) => {
            archive = prepared
              ? await prepared.package(gameId, { accessToken: request.body.accessToken })
              : await artifacts.createLocal(project, cover, request.body.multiplayer);
            return build.succeeded(archive);
          },
          request.body.accessToken,
          { title: request.body.title.trim(), description: request.body.description?.trim() },
        ).finally(() => Promise.all([archive, prepared].map((resource) =>
          resource?.dispose().catch((error) => request.log.warn({ err: error }, "Could not remove publish temporary files")),
        )));
        await projects.setPublication(project.id, publicationOf(result.game));
        events.publish(project.id, "publish.completed", { game: result.game });
        return reply.code(201).send(result);
      } catch (cause) {
        build.failed(cause);
        const error = cause instanceof Error ? cause.message : String(cause);
        events.publish(project.id, "publish.error", { error });
        const statusCode = cause instanceof PublishError || cause instanceof RemotePublishError ? cause.statusCode : 502;
        return reply.code(statusCode).send({ error });
      } finally {
        publishing.delete(project.id);
      }
    },
  );

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/publish/contents", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    try {
      return await publishContents(project);
    } catch (cause) {
      if (cause instanceof PublishError) return reply.code(409).send({ error: cause.message });
      throw cause;
    }
  });

  app.post<{ Params: { projectId: string } }>("/projects/:projectId/build", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    if (agents.isProjectBusy(project.id)) return reply.code(409).send({ error: "Wait for the agent to finish before building" });
    if (publishing.has(project.id)) return reply.code(409).send({ error: "Project is already being published" });
    if (building.has(project.id)) return reply.code(409).send({ error: "The web build is already being exported" });
    building.add(project.id);
    try {
      const disposition = projectZipDisposition(project.name);
      const artifact = await buildArtifact(project, "export", () => artifacts.build(project));
      const download = createReadStream(artifact.file);
      const stopDownload = () => download.destroy();
      reply.raw.once("close", stopDownload);
      download.once("close", () => {
        reply.raw.off("close", stopDownload);
        void artifact.dispose().catch((error) => request.log.warn({ err: error }, "Could not remove game archive"));
      });
      if (reply.raw.destroyed) {
        download.destroy();
        return reply;
      }
      return reply
        .header("content-type", "application/zip")
        .header("content-length", artifact.byteLength)
        .header("content-disposition", disposition)
        .send(download);
    } catch (cause) {
      const statusCode = cause instanceof PublishError ? cause.statusCode : 500;
      return reply.code(statusCode).send({ error: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      building.delete(project.id);
    }
  });

  app.post<{ Params: { projectId: string } }>("/projects/:projectId/export", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    if (agents.isProjectBusy(project.id)) return reply.code(409).send({ error: "Wait for the agent to finish before exporting" });
    try {
      // An archive of settings that can't be read would carry stand-ins for them.
      await projects.readySettings(project.id);
    } catch (cause) {
      return reply.code(409).send({ error: (cause as Error).message });
    }
    try {
      const archive = await exportProjectArchive(project);
      return reply
        .header("content-type", "application/zip")
        .header("content-disposition", projectZipDisposition(project.name))
        .send(archive);
    } catch (cause) {
      if (cause instanceof ProjectArchiveError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });

  app.get<{ Params: { projectId: string }; Querystring: { cursor?: string; epoch?: string } }>("/projects/:projectId/events", async (request, reply) => {
    const project = projects.get(request.params.projectId);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const cursor = Number(request.query.cursor ?? request.headers["last-event-id"] ?? 0) || 0;
    if ((request.query.epoch && request.query.epoch !== notices.epoch) || !events.canReplay(project.id, cursor)) {
      return reply.code(409).send({ error: "Event cursor expired" });
    }
    const keepOpen = openEventStream(request, reply);
    const send = (event: RuntimeEvent) => {
      reply.raw.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    for (const event of events.since(project.id, cursor)) send(event);
    const unsubscribe = events.subscribe(project.id, send);
    openStreams.set(project.id, (openStreams.get(project.id) ?? 0) + 1);
    void syncFileWatch(project.workspacePath);
    keepOpen(() => {
      unsubscribe();
      const left = (openStreams.get(project.id) ?? 1) - 1;
      if (left > 0) openStreams.set(project.id, left);
      else {
        openStreams.delete(project.id);
        fileWatches.close(project.workspacePath);
      }
    });
  });

  app.get<{ Params: { operationId: string }; Querystring: { cursor?: string } }>("/settings/model-auth/:operationId/events", async (request, reply) => {
    const cursor = Number(request.query.cursor ?? request.headers["last-event-id"] ?? 0) || 0;
    try {
      const history = modelAuth.eventsSince(request.params.operationId, cursor);
      const keepOpen = openEventStream(request, reply);
      const send = (event: ReturnType<typeof modelAuth.eventsSince>[number]) => {
        reply.raw.write(`id: ${event.id}\nevent: model-auth\ndata: ${JSON.stringify(event)}\n\n`);
        if (event.type === "completed" || event.type === "cancelled" || event.type === "error") reply.raw.end();
      };
      for (const event of history) {
        send(event);
        if (reply.raw.writableEnded) return;
      }
      keepOpen(modelAuth.subscribe(request.params.operationId, send));
    } catch (cause) {
      if (cause instanceof ModelAuthError) return reply.code(cause.statusCode).send({ error: cause.message });
      throw cause;
    }
  });

  app.addHook("onListen", async () => {
    const address = app.server.address();
    if (address && typeof address === "object") await externalMcp.listening(`http://127.0.0.1:${address.port}${EXTERNAL_MCP_PATH}`);
  });

  app.addHook("onClose", async () => {
    // One step failing must not leave agents, their CLIs or preview servers running, so the rest still run.
    const failures: unknown[] = [];
    const step = async (run: () => unknown) => {
      try {
        await run();
      } catch (err) {
        failures.push(err);
        app.log.warn({ err }, "A step of closing the daemon failed");
      }
    };
    await step(() => pendingWrites.stop());
    await step(() => pluginMediaProviders.close());
    await step(() => pluginServices.native.stopPersistent());
    await step(() => limitContinuations.close());
    await step(() => scheduledMessages.close());
    // Indexing writes to the plugin store and restarts sessions; it finishes before they close.
    await step(() => pluginServicesReady);
    await step(() => catalogRefresh.close());
    await step(() => externalMcp.close());
    await step(() => codexImages.close());
    await step(() => projectNaming.close());
    await step(() => pluginMcpHost.close());
    await step(() => pluginDevelopment.close());
    await step(() => fileWatches.dispose());
    await step(() => pluginServices.close());
    await step(async () => (await pluginUi?.catch(() => undefined))?.close());
    await step(() => cloudModels.setSession(null));
    await step(() => canvasStore.close());
    await step(() => modelAuth.close());
    await step(() => agents.close());
    await step(() => agentRuntimes.close());
    await step(() => setPluginAgentDefinitions([]));
    await step(() => Promise.allSettled([...agentPlaytests.values()].map((driver) => driver.cleanup())));
    await step(() => pluginGamesForPlugins.close());
    await step(() => { for (const projectId of [...pluginGames.keys()]) closePluginGame(projectId); });
    await step(() => options.playtestDriver?.close());
    await step(() => options.browserDriver?.close());
    await step(() => conversationImages.flush());
    await step(() => previews.stopAll());
    await step(() => localMultiplayer.close());
    await step(() => artifacts.close());
    await step(() => examples.close());
    await step(() => localPublisher?.close());
    // Whoever closed the daemon still learns that it did not close cleanly.
    if (failures.length) throw failures[0];
  });
  return Object.assign(app, {
    prepareEditorShutdown: () => pluginServices.hosts.editors.prepareShutdown(),
    cancelEditorShutdown: () => pluginServices.hosts.editors.cancelShutdown(),
  });
}

/**
 * Published games sign players in through the OhMyGame cloud, which also hosts their pages.
 * A development cloud on plain HTTP offers no sign-in.
 */
function publishedGameAccount(issuer: string | undefined): GameAccountConfig | undefined {
  const account = issuer ? { issuer: issuer.replace(/\/+$/, "") } : undefined;
  return isGameAccountConfig(account) ? account : undefined;
}

/** The game service published games keep cloud saves on; only an HTTPS origin qualifies. */
function publishedGameService(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const origin = url.replace(/\/+$/, "") + "/";
  return isCloudConfig({ serverUrl: origin, gameId: "check" }) ? origin : undefined;
}


function projectZipDisposition(name: string): string {
  return `attachment; filename="${encodeURIComponent(toUSVString(name))}.zip"`;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function isWebp(value: unknown): value is Buffer {
  return Buffer.isBuffer(value) && sniffImageType(value) === "image/webp";
}

/** Keeps an image sent in a conversation as one of the project's references, on this computer only. */
async function addConversationImageToProject(
  projects: ProjectManager,
  projectId: string,
  image: PromptImage,
  index: number,
): Promise<void> {
  const contents = Buffer.from(image.data, "base64");
  const extension = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
  }[image.mediaType];
  const originalName = path.basename(image.name ?? `Image ${index + 1}`);
  const stem = path.basename(originalName, path.extname(originalName)).trim() || `Image ${index + 1}`;
  await projects.addMedia(projectId, `${stem}${extension}`, { bytes: contents }, { placement: "reference" });
}

function isCreateConversationRequest(value: unknown): value is CreateConversationRequest | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== "model" && key !== "reasoningLevel" && key !== "nativeReasoningLevel")) return false;
  if (body.nativeReasoningLevel !== undefined && (typeof body.nativeReasoningLevel !== "string" || !body.nativeReasoningLevel || body.nativeReasoningLevel.length > 100)) return false;
  if (body.reasoningLevel !== undefined && !AGENT_REASONING_LEVELS.includes(body.reasoningLevel as AgentReasoningLevel)) return false;
  if (body.model === undefined) return true;
  return isAgentModelRef(body.model);
}

function isAgentModelRef(value: unknown): value is AgentModelRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const model = value as Record<string, unknown>;
  return Object.keys(model).every((key) => key === "provider" || key === "id") &&
    typeof model.provider === "string" && model.provider.length > 0 && model.provider.length <= 100 &&
    typeof model.id === "string" && model.id.length > 0 && model.id.length <= 200;
}

function effectiveReasoningLevel(
  model: RuntimeModel,
  requested: AgentReasoningLevel | undefined,
  fallback: AgentReasoningLevel,
): AgentReasoningLevel {
  return clampReasoningLevel(requested ?? fallback, supportedReasoningLevels(model));
}

function defaultReasoningLevel(cwd: string, agentDir: string): AgentReasoningLevel {
  return parseReasoningLevel(SettingsManager.create(cwd, agentDir).getDefaultThinkingLevel()) ?? "medium";
}

function configuredDefaultModel(cwd: string, agentDir: string): AgentModelRef | undefined {
  const settings = SettingsManager.create(cwd, agentDir);
  const provider = settings.getDefaultProvider();
  const id = settings.getDefaultModel();
  return provider && id ? { provider, id } : undefined;
}

/** What a project is, for matching plugins' `appliesTo`. */
function projectKindOf(project: Pick<ProjectState, "type" | "pluginType">): ProjectKind {
  return { type: project.type, ...(project.pluginType ? { pluginType: { id: project.pluginType.id } } : {}) };
}

function sanitizeMoveOverUiPrefs(raw: unknown): MoveOverUiPrefs | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const str = (key: string, max = 64) => {
    const value = input[key];
    return typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : undefined;
  };
  const bool = (key: string) => (typeof input[key] === "boolean" ? (input[key] as boolean) : undefined);
  const prefs: MoveOverUiPrefs = {
    ...(str("language") ? { language: str("language") } : {}),
    ...(str("appearance") ? { appearance: str("appearance") } : {}),
    ...(str("palette") ? { palette: str("palette") } : {}),
    ...(str("chatFont") ? { chatFont: str("chatFont") } : {}),
    ...(str("openTo") ? { openTo: str("openTo") } : {}),
    ...(str("sendKey") ? { sendKey: str("sendKey") } : {}),
    ...(bool("runNotifications") !== undefined ? { runNotifications: bool("runNotifications") } : {}),
    ...(bool("runSound") !== undefined ? { runSound: bool("runSound") } : {}),
    ...(bool("keepAwake") !== undefined ? { keepAwake: bool("keepAwake") } : {}),
    ...(bool("autoUpdate") !== undefined ? { autoUpdate: bool("autoUpdate") } : {}),
  };
  return Object.keys(prefs).length ? prefs : undefined;
}

function moveOverBackupPath(): string {
  return moveOverExportPath("OhMyGame-v5-backup", ".zip");
}

function moveOverGuidePath(): string {
  return moveOverExportPath("OhMyGame-v5-migration-guide", ".md");
}

function moveOverExportPath(prefix: string, ext: string): string {
  const home = homedir();
  const directory = [path.join(home, "Downloads"), path.join(home, "Games")].find((candidate) => existsSync(candidate)) ?? home;
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const stem = `${prefix}-${date}`;
  for (let index = 1; ; index++) {
    const candidate = path.join(directory, index === 1 ? `${stem}${ext}` : `${stem}-${index}${ext}`);
    if (!existsSync(candidate) && !existsSync(`${candidate}.tmp`)) return candidate;
  }
}

async function readMoveOverDone(directory: string): Promise<{ projects: Record<string, string>; keptInPlace: Set<string> }> {
  try {
    const raw = JSON.parse(await readFile(path.join(directory, "moved-over.json"), "utf8")) as {
      projects?: Record<string, string>;
      keptInPlace?: unknown;
    };
    return {
      projects: raw?.projects && typeof raw.projects === "object" ? raw.projects : {},
      keptInPlace: new Set(Array.isArray(raw?.keptInPlace) ? raw.keptInPlace.filter((id): id is string => typeof id === "string") : []),
    };
  } catch {
    return { projects: {}, keptInPlace: new Set() };
  }
}
