import { useRef, useSyncExternalStore } from "react";
import type { AssetCanvasNode } from "../shared/contracts.js";
import type { CanvasWorkspaceDetail } from "../shared/canvas-workspace.js";
import type { CanvasDocuments } from "./canvas-document-node.js";
import type { CanvasTables } from "./canvas-table-node.js";

export type CanvasDocument = CanvasWorkspaceDetail["documents"][number];

/**
 * The workspace's documents and tables as the new editor's node bodies read them. The workspace makes both
 * objects again on each render; a body follows only its own document, so typing in one doesn't draw the others.
 * Their actions reach the workspace through refs, so a body may call them from the last render it drew in.
 */
export class CanvasContent {
  #listeners = new Set<() => void>();
  constructor(public documents: CanvasDocuments, public tables: CanvasTables) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  /** Takes the workspace's latest documents and tables. */
  set(documents: CanvasDocuments, tables: CanvasTables): void {
    const before = this.documents, beforeTables = this.tables;
    this.documents = documents; this.tables = tables;
    const changed = before.documents !== documents.documents || before.generations !== documents.generations
      || before.documentIssues !== documents.documentIssues || beforeTables.issues !== tables.issues;
    if (changed) for (const listener of this.#listeners) listener();
  }

  readonly document = (id: string | undefined): CanvasDocument | undefined => id ? this.documents.documents.find((doc) => doc.id === id) : undefined;
}

/** What `read` gives, the same array while each item in it is the same, so a body draws again only when one changes. */
export function useItems<T>(subscribe: (listener: () => void) => () => void, read: () => readonly T[]): readonly T[] {
  const last = useRef<readonly T[]>([]);
  return useSyncExternalStore(subscribe, () => {
    const found = read();
    if (found.length !== last.current.length || found.some((item, index) => item !== last.current[index])) last.current = found;
    return last.current;
  });
}

/** The documents that `sources` show. */
export function useSourceDocuments(content: CanvasContent, sources: readonly AssetCanvasNode[]): readonly CanvasDocument[] {
  return useItems(content.subscribe, () => sources.flatMap((source) => {
    const doc = source.type === "document" ? content.document(source.data.documentId) : undefined;
    return doc ? [doc] : [];
  }));
}
