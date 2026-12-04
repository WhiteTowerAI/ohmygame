import { Fragment, useEffect, useRef, useState } from "react";
import type { AssetCanvasNodeType, ProjectState } from "../shared/contracts.js";
import type { ProjectPluginCanvas } from "../shared/plugins.js";
import { isMac, shortcut } from "./command-menu.js";
import { CanvasContextMenu, useCanvasCenter, type CanvasContextMenuState } from "./editor-canvas.js";
import { MediaPicker, type ProjectMedia } from "./media-picker.js";
import { type PluginCommandTarget, usePluginSlot } from "./project-plugin-contributions.js";
import { Box, ChevronRight, Clipboard, Copy, Database, Download, Duplicate, FileText, Film, Folder, FolderPlus, Headphones, Image as ImageIcon, Layers3, Maximize, Pencil, Plug, Plus, Redo2, RefreshCw, Running, Skill, Trash2, Type, Undo2, Upload, type IconComponent } from "./icons.js";
import { t } from "./i18n.js";

/** The old and new board editors' add menus and context menu, and what plugins' canvas commands get. */
export type CanvasNodeCreationAction = { kind: "node"; type: Exclude<AssetCanvasNodeType, "asset" | "plugin" | "group" | "file"> } | { kind: "plugin"; node: string };
export interface CanvasNodeCreationLeaf {
  label: string;
  /** Shown on hover; only plugin nodes, whose names can't explain themselves, have one. */
  description?: string;
  icon: IconComponent;
  action: CanvasNodeCreationAction;
}
export interface CanvasNodeCreationBranch {
  label: string;
  icon: IconComponent;
  children: CanvasNodeCreationLeaf[];
}
export interface OpenCanvasNodeCreationBranch {
  branch: CanvasNodeCreationBranch;
  top: number;
}
export type CanvasNodeCreationItem = CanvasNodeCreationLeaf | CanvasNodeCreationBranch;
export interface CanvasNodeCreationGroup {
  label: string;
  items: CanvasNodeCreationItem[];
}

export const BASE_CANVAS_NODE_CREATION_ITEMS: CanvasNodeCreationItem[] = [
  { label: t("assetCanvas.node.text"), icon: Type, action: { kind: "node", type: "text" } },
  { label: t("assetCanvas.node.document"), icon: FileText, action: { kind: "node", type: "document" } },
  { label: t("assetCanvas.node.table"), icon: Database, action: { kind: "node", type: "table" } },
  { label: t("assetCanvas.node.image"), icon: ImageIcon, action: { kind: "node", type: "image" } },
  { label: t("assetCanvas.node.video"), icon: Film, action: { kind: "node", type: "video" } },
  { label: t("assetCanvas.node.audio"), icon: Headphones, action: { kind: "node", type: "audio" } },
  { label: t("assetCanvas.node.threeD"), icon: Box, children: [
    { label: t("assetCanvas.node.model3d"), icon: Box, action: { kind: "node", type: "model-3d" } },
    { label: t("assetCanvas.node.animate3d"), icon: Running, action: { kind: "node", type: "animate-3d" } },
  ] },
];

export function isCanvasNodeCreationLeaf(item: CanvasNodeCreationItem): item is CanvasNodeCreationLeaf {
  return "action" in item;
}

export function canvasCreationGroups(pluginCanvas: ProjectPluginCanvas = { nodes: [] }): CanvasNodeCreationGroup[] {
  const pluginNodes = pluginCanvas.nodes;
  // Each plugin's nodes sit together, under the plugin's name.
  const plugins = [...new Set(pluginNodes.map((node) => node.plugin))].map((plugin): CanvasNodeCreationItem => {
    const nodes = pluginNodes.filter((node) => node.plugin === plugin);
    const leaves = nodes.map((node): CanvasNodeCreationLeaf => ({ label: node.title, ...(node.description ? { description: node.description } : {}), icon: Plug, action: { kind: "plugin", node: node.id } }));
    return leaves.length === 1 ? leaves[0]! : { label: nodes[0]!.pluginName, icon: Plug, children: leaves };
  });
  return [
    { label: t("assetCanvas.group.nodes"), items: BASE_CANVAS_NODE_CREATION_ITEMS },
    ...(plugins.length ? [{ label: t("assetCanvas.group.plugins"), items: plugins }] : []),
  ];
}

/** A board, for a plugin's `canvas.add` command. */
export function canvasBoardTarget(boardId: string): PluginCommandTarget {
  return { input: { boardId } };
}

/** A node, for a plugin's `canvas.node` command. */
export function canvasNodeTarget(boardId: string, node: { id: string; type?: string; data: object }): PluginCommandTarget {
  const assetId = "assetId" in node.data && typeof node.data.assetId === "string" ? node.data.assetId : undefined;
  return { input: { boardId, nodeId: node.id, nodeType: node.type ?? "asset", ...(assetId ? { assetId } : {}) } };
}

export function AssetCanvasAddControl({
  project,
  pluginCanvas,
  boardId,
  importing,
  onAdd,
  onAddAsset,
  onUpload,
}: {
  project: Pick<ProjectState, "id" | "name" | "type">;
  pluginCanvas: ProjectPluginCanvas;
  boardId: string;
  importing: boolean;
  onAdd: (item: CanvasNodeCreationLeaf, position: { x: number; y: number }) => void;
  onAddAsset: (file: ProjectMedia, position: { x: number; y: number }) => void;
  onUpload: (files: File[], position: { x: number; y: number }) => void;
}) {
  const creationGroups = canvasCreationGroups(pluginCanvas);
  const addSlot = usePluginSlot("canvas.add");
  const [addOpen, setAddOpen] = useState(false);
  const [openCreationBranch, setOpenCreationBranch] = useState<OpenCanvasNodeCreationBranch>();
  const [libraryOpen, setLibraryOpen] = useState(false);
  const addMenu = useRef<HTMLDivElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const placementPosition = useCanvasCenter();

  useEffect(() => {
    if (!addOpen) return;

    const closeOutside = (event: PointerEvent) => {
      if (!addMenu.current?.contains(event.target as globalThis.Node)) setAddOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAddOpen(false);
    };

    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [addOpen]);

  function addItem(item: CanvasNodeCreationLeaf): void {
    const position = placementPosition();
    if (!position) return;
    onAdd(item, position);
    setAddOpen(false);
  }

  return <>
      <div ref={addMenu} className="canvas-add-node">
        {addOpen ? (
          <div className="canvas-add-node-menu-shell">
            <div className="canvas-add-node-menu" role="menu" aria-label={t("assetCanvas.addNode")}>
              {creationGroups.map((group) => <Fragment key={group.label}>
                <span className="canvas-add-node-menu-label">{group.label}</span>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  if (!isCanvasNodeCreationLeaf(item)) return <button
                    type="button"
                    role="menuitem"
                    key={item.label}
                    aria-haspopup="menu"
                    aria-expanded={openCreationBranch?.branch === item}
                    onPointerEnter={(event) => setOpenCreationBranch({ branch: item, top: event.currentTarget.offsetTop })}
                    onClick={(event) => setOpenCreationBranch({ branch: item, top: event.currentTarget.offsetTop })}
                  ><Icon size={15} /><span>{item.label}</span><ChevronRight className="canvas-add-node-submenu-arrow" size="sm" /></button>;
                  return <button type="button" role="menuitem" key={item.label} title={item.description} onPointerEnter={() => setOpenCreationBranch(undefined)} onClick={() => addItem(item)}><Icon size={15} /><span>{item.label}</span></button>;
                })}
              </Fragment>)}
              <span className="canvas-add-node-menu-label">{t("assetCanvas.group.assets")}</span>
              <button type="button" role="menuitem" disabled={importing} onPointerEnter={() => setOpenCreationBranch(undefined)} onClick={() => uploadInput.current?.click()}><Upload size="sm" /><span>{importing ? t("assetCanvas.uploading") : t("assetCanvas.upload")}</span></button>
              <button type="button" role="menuitem" onPointerEnter={() => setOpenCreationBranch(undefined)} onClick={() => { setAddOpen(false); setLibraryOpen(true); }}><Folder size="sm" /><span>{t("assetCanvas.fromLibrary")}</span></button>
              {/* The project's plugins' ways to add to this board. */}
              {addSlot.commands.map((command) => <button type="button" role="menuitem" key={command.id} onPointerEnter={() => setOpenCreationBranch(undefined)}
                onClick={() => { setAddOpen(false); void addSlot.run(command, canvasBoardTarget(boardId)); }}><Plug size="sm" /><span>{command.title}</span></button>)}
            </div>
            {openCreationBranch ? <div className="canvas-add-node-submenu" role="menu" aria-label={openCreationBranch.branch.label} style={{ top: openCreationBranch.top }}>
              {openCreationBranch.branch.children.map((child) => { const ChildIcon = child.icon; return <button type="button" role="menuitem" key={child.label} title={child.description} onClick={() => addItem(child)}><ChildIcon size={15} /><span>{child.label}</span></button>; })}
            </div> : null}
          </div>
        ) : null}
        <input
          ref={uploadInput}
          hidden
          type="file"
          multiple
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = "";
            const position = placementPosition();
            if (files.length && position) onUpload(files, position);
            setAddOpen(false);
          }}
        />
        <button className={addOpen ? "is-active" : undefined} type="button" data-tooltip={t("assetCanvas.addNode")} aria-label={t("assetCanvas.addNode")} aria-expanded={addOpen} onClick={() => { setOpenCreationBranch(undefined); setAddOpen((open) => !open); }}>
          <Plus size="md" />
        </button>
      </div>
      {libraryOpen ? <MediaPicker title={t("assetCanvas.addFromLibrary")} projectId={project.id} accept={isCanvasNodeMedia} onClose={() => setLibraryOpen(false)} onSelect={(file) => {
        const position = placementPosition();
        if (position) onAddAsset(file, position);
        setLibraryOpen(false);
      }} /> : null}
  </>;
}

export function AssetCanvasContextMenu({
  pluginCanvas,
  onUseInDocument,
  menu,
  canUndo,
  canRedo,
  canPaste,
  canDuplicate,
  canUngroup,
  canView,
  canDownload,
  canSendToProject,
  nodeActionsDisabled,
  importing,
  onClose,
  onUndo,
  onRedo,
  onPaste,
  onAdd,
  onUpload,
  onView,
  onDownload,
  onSendToProject,
  onCopy,
  onDuplicate,
  onUngroup,
  onDelete,
  onRename,
  onCopyId,
  onRegenerate,
  onBatch,
  onSaveStyleSkill,
  pluginTarget,
}: {
  pluginCanvas: ProjectPluginCanvas;
  onUseInDocument?: () => void;
  menu: CanvasContextMenuState;
  canUndo: boolean;
  canRedo: boolean;
  canPaste: boolean;
  canDuplicate: boolean;
  canUngroup: boolean;
  canView: boolean;
  canDownload: boolean;
  canSendToProject: boolean;
  nodeActionsDisabled: boolean;
  importing: boolean;
  onClose: () => void;
  onUndo: () => unknown;
  onRedo: () => unknown;
  onPaste: () => void;
  onAdd: (item: CanvasNodeCreationLeaf) => void;
  /** Absent where the editor can't import files yet. */
  onUpload?: (files: File[]) => void;
  onView: () => void;
  onDownload: () => void;
  onSendToProject: () => void;
  onCopy: () => void;
  onDuplicate: () => void;
  onUngroup: () => void;
  onDelete: () => void;
  onRename?: () => void;
  onCopyId?: () => void;
  onRegenerate?: () => void;
  onBatch?: () => void;
  onSaveStyleSkill?: () => void;
  /** The node, for the project's plugins' entries (`canvas.node`). */
  pluginTarget?: PluginCommandTarget;
}) {
  const creationGroups = canvasCreationGroups(pluginCanvas);
  const nodeSlot = usePluginSlot("canvas.node");
  const uploadInput = useRef<HTMLInputElement>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addToOpen, setAddToOpen] = useState(false);
  const [openCreationBranch, setOpenCreationBranch] = useState<OpenCanvasNodeCreationBranch>();
  const run = (action: () => unknown) => {
    action();
    onClose();
  };
  const creationItems = <>
    {creationGroups.map((group) => <Fragment key={group.label}>
      <span className="canvas-context-menu-label">{group.label}</span>
      {group.items.map((item) => {
        const Icon = item.icon;
        if (!isCanvasNodeCreationLeaf(item)) return <button
          type="button"
          role="menuitem"
          key={item.label}
          aria-haspopup="menu"
          aria-expanded={openCreationBranch?.branch === item}
          onPointerEnter={(event) => setOpenCreationBranch({ branch: item, top: event.currentTarget.offsetTop })}
          onClick={(event) => setOpenCreationBranch({ branch: item, top: event.currentTarget.offsetTop })}
        ><Icon size={15} /><span>{item.label}</span><ChevronRight size="sm" /></button>;
        return <button type="button" role="menuitem" key={item.label} title={item.description} onPointerEnter={() => setOpenCreationBranch(undefined)} onClick={() => run(() => onAdd(item))}><Icon size={15} /><span>{item.label}</span></button>;
      })}
    </Fragment>)}
  </>;
  const creationBranch = openCreationBranch ? <div className="canvas-context-branch-menu" role="menu" aria-label={openCreationBranch.branch.label} style={{ top: openCreationBranch.top }}>
    {openCreationBranch.branch.children.map((child) => { const ChildIcon = child.icon; return <button type="button" role="menuitem" key={child.label} title={child.description} onClick={() => run(() => onAdd(child))}><ChildIcon size={15} /><span>{child.label}</span></button>; })}
  </div> : null;

  const ungroupItem = <button type="button" role="menuitem" onClick={() => run(onUngroup)}><Layers3 size="sm" /><span>{t("assetCanvas.ungroup")}</span></button>;
  const projectItem = (label: string) => <button type="button" role="menuitem" key="project" disabled={nodeActionsDisabled} onClick={() => run(onSendToProject)}><FolderPlus size="sm" /><span>{label}</span></button>;
  const documentItem = (label: string) => onUseInDocument ? <button type="button" role="menuitem" key="document" onClick={() => run(onUseInDocument)}><FileText size="sm" /><span>{label}</span></button> : null;
  // Node actions in groups by what they're for, each group shown only when it has an action.
  const nodeSections = [
    [canView ? <button type="button" role="menuitem" key="view" disabled={nodeActionsDisabled} onClick={() => run(onView)}><Maximize size="sm" /><span>{t("assetCanvas.viewAction")}</span></button> : null],
    [
      onRegenerate ? <button type="button" role="menuitem" key="regenerate" onClick={() => run(onRegenerate)}><RefreshCw size="sm" /><span>{t("assetCanvas.regenerateFrom")}</span></button> : null,
      onBatch ? <button type="button" role="menuitem" key="batch" onClick={() => run(onBatch)}><Layers3 size="sm" /><span>{t("assetCanvas.batchRun")}</span></button> : null,
    ],
    [
      <button type="button" role="menuitem" key="copy" disabled={nodeActionsDisabled} onClick={() => run(onCopy)}><Copy size="sm" /><span>{t("assetCanvas.copyNode")}</span><kbd>{shortcut("c")}</kbd></button>,
      <button type="button" role="menuitem" key="duplicate" disabled={nodeActionsDisabled || !canDuplicate} onClick={() => run(onDuplicate)}><Duplicate size="sm" /><span>{t("common.duplicate")}</span></button>,
      onRename ? <button type="button" role="menuitem" key="rename" onClick={() => run(onRename)}><Pencil size="sm" /><span>{t("common.rename")}</span></button> : null,
      onCopyId ? <button type="button" role="menuitem" key="copy-id" onClick={() => run(onCopyId)}><Copy size="sm" /><span>{t("assetCanvas.copyNodeId")}</span></button> : null,
      canUngroup ? <Fragment key="ungroup">{ungroupItem}</Fragment> : null,
    ],
    [
      canDownload ? <button type="button" role="menuitem" key="download" disabled={nodeActionsDisabled} onClick={() => run(onDownload)}><Download size="sm" /><span>{t("assetCanvas.download")}</span></button> : null,
      // Both places to add the node to share one entry.
      canSendToProject && onUseInDocument ? <div className="canvas-context-submenu-root" key="add-to" onPointerEnter={() => setAddToOpen(true)}>
        <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={addToOpen} onClick={() => setAddToOpen(true)}><FolderPlus size="sm" /><span>{t("assetCanvas.addTo")}</span><ChevronRight size="sm" /></button>
        {addToOpen ? <div className="canvas-context-add-menu">
          <div className="canvas-context-submenu" role="menu" aria-label={t("assetCanvas.addTo")}>{projectItem(t("assetCanvas.addToProjectTarget"))}{documentItem(t("assetCanvas.addToDocumentTarget"))}</div>
        </div> : null}
      </div> : canSendToProject ? projectItem(t("assetCanvas.addToProject")) : documentItem(t("assetCanvas.addToDocument")),
    ],
    [onSaveStyleSkill ? <button type="button" role="menuitem" key="style-skill" onClick={() => run(onSaveStyleSkill)}><Skill size="sm" /><span>{t("skillRequest.styleLabel")}</span></button> : null],
    pluginTarget ? nodeSlot.commands.map((command) => <button key={command.id} type="button" role="menuitem" disabled={nodeActionsDisabled} onClick={() => run(() => void nodeSlot.run(command, pluginTarget))}><Plug size="sm" /><span>{command.title}</span></button>) : [],
    [<button className="is-danger" type="button" role="menuitem" key="delete" disabled={nodeActionsDisabled} onClick={() => run(onDelete)}><Trash2 size="sm" /><span>{t("common.delete")}</span><kbd>{isMac() ? "⌫" : "Del"}</kbd></button>],
  ].map((section) => section.filter(Boolean)).filter((section) => section.length);

  // A double-click on the canvas opens just the Add node list.
  if (menu.kind === "add") return (
    <CanvasContextMenu screenPosition={menu.screenPosition} label={t("assetCanvas.addNode")} onClose={onClose}>
      {creationItems}
      {creationBranch}
    </CanvasContextMenu>
  );

  return (
    <CanvasContextMenu screenPosition={menu.screenPosition} label={menu.kind === "pane" ? t("assetCanvas.canvasActions") : t("assetCanvas.nodeActions")} onClose={onClose}>
      {menu.kind === "pane" ? <>
        {canUngroup ? ungroupItem : null}
        <div className="canvas-context-submenu-root" onPointerEnter={() => setAddOpen(true)}>
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={addOpen} onClick={() => setAddOpen(true)}><Plus size="sm" /><span>{t("assetCanvas.addNode")}</span><ChevronRight size="sm" /></button>
          {addOpen ? <div className="canvas-context-add-menu">
            <div className="canvas-context-submenu" role="menu" aria-label={t("assetCanvas.addNode")}>{creationItems}</div>
            {creationBranch}
          </div> : null}
        </div>
        {onUpload ? <>
          <button type="button" role="menuitem" disabled={importing} onClick={() => uploadInput.current?.click()}><Upload size="sm" /><span>{importing ? t("assetCanvas.uploading") : t("assetCanvas.upload")}</span></button>
          <input
            ref={uploadInput}
            hidden
            type="file"
            multiple
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = "";
              if (files.length) onUpload(files);
              onClose();
            }}
          />
        </> : null}
        <div className="canvas-project-menu-separator" role="separator" />
        <button type="button" role="menuitem" disabled={!canUndo} onClick={() => run(onUndo)}><Undo2 size="sm" /><span>{t("assetCanvas.undo")}</span></button>
        <button type="button" role="menuitem" disabled={!canRedo} onClick={() => run(onRedo)}><Redo2 size="sm" /><span>{t("assetCanvas.redo")}</span></button>
        <button type="button" role="menuitem" disabled={!canPaste} onClick={() => run(onPaste)}><Clipboard size="sm" /><span>{t("assetCanvas.paste")}</span></button>
      </> : nodeSections.map((section, index) => <Fragment key={index}>
        {index ? <div className="canvas-project-menu-separator" role="separator" /> : null}
        {section}
      </Fragment>)}
    </CanvasContextMenu>
  );
}

export function isCanvasNodeMedia(file: ProjectMedia): boolean {
  return file.mediaType === "image" || file.mediaType === "video" || file.mediaType === "audio" || file.mediaType === "model";
}
