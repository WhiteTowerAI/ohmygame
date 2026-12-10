// The canvas's table node: a sheet the person edits cell by cell, kept in `.ohmygame/canvas/tables/`. Cells pasted from a
// spreadsheet fill from the chosen one; a CSV comes in in its place (the engine reads it) and goes out as one.
import { type CanvasCell, type CanvasTable, parseDelimited, TABLE_LIMITS } from "@omg/protocol";
import type { NodeProps } from "@xyflow/react";
import { memo, useContext, useEffect, useRef, useState } from "react";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Columns2, Download, Plus, Trash2, Upload } from "../icons.ts";
import { download } from "../download.ts";
import { Actions, handles, Resizer, type Shown } from "./canvas-nodes.tsx";

/** Rows a table node draws; the rest are said as a count. */
const SHOWN_ROWS = 200;
const freshId = () => ("randomUUID" in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
type Spot = { row: string; column: string };

/** What a person typed, as the column keeps it: numbers and true/false where the column says (the engine checks it). */
function typedCell(text: string, type: CanvasTable["columns"][number]["type"]): CanvasCell {
  if (type === "text") return text;
  if (!text.trim()) return null;
  if (type === "number") return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text.trim()) ? Number(text) : text;
  return /^(true|yes|1)$/i.test(text.trim()) ? true : /^(false|no|0)$/i.test(text.trim()) ? false : text;
}

/** A CSV of the table, its first row the column titles. */
function csvOf(table: CanvasTable): string {
  const field = (value: CanvasCell | undefined) => {
    const text = String(value ?? "");
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [table.columns.map((column) => field(column.title)), ...table.rows.map((row) => table.columns.map((column) => field(row.cells[column.id])))];
  return `${lines.map((line) => line.join(",")).join("\r\n")}\r\n`;
}

/**
 * A table (.ohmygame/canvas/tables/<id>.json): read in the node; once selected, a cell or a column's title is written by
 * clicking it, and the footer adds rows and columns or removes the chosen cell's. Each change is one to undo. What an
 * agent writes meanwhile shows, unless a cell is being written.
 */
export const TableNode = memo(function TableNode({ data: { node, table }, selected }: NodeProps<Shown>) {
  const { change, readOnly } = useContext(Actions);
  const title = node.title || table?.title || t("canvas.kind.table");
  const editable = !readOnly && !!table;
  const [local, setLocal] = useState(table);
  const [spot, setSpot] = useState<Spot>();
  const [draft, setDraft] = useState("");
  const [name, setName] = useState(title);
  const titleInput = useRef<HTMLInputElement>(null);
  const cellInput = useRef<HTMLInputElement>(null);
  // Each cell opened is a new turn; a cell's input closed another way (Enter, Escape, removing) doesn't save on blur.
  const turn = useRef(0);
  useEffect(() => {
    if (!cellInput.current) setLocal(table);
  }, [table]);
  useEffect(() => {
    if (window.document.activeElement !== titleInput.current) setName(title);
  }, [node, title]);
  useEffect(() => {
    if (!selected) setSpot(undefined);
  }, [selected]);
  useEffect(() => {
    if (spot) cellInput.current?.focus();
  }, [spot]);

  const save = (next: CanvasTable) => {
    if (!local) return;
    setLocal(next);
    void change([{ op: "table", id: node.id, columns: next.columns, rows: next.rows }]);
  };
  const cellText = (row: CanvasTable["rows"][number], column: string) => String(row.cells[column] ?? "");
  const open = (next: Spot) => {
    if (!local) return;
    const row = local.rows.find((each) => each.id === next.row);
    turn.current++;
    setDraft(next.row === "head" ? (local.columns.find((column) => column.id === next.column)?.title ?? "") : row ? cellText(row, next.column) : "");
    setSpot(next);
  };
  /** Saves the cell being written, if it changed. */
  const commit = () => {
    if (!local || !spot) return;
    const column = local.columns.find((each) => each.id === spot.column);
    if (!column) return;
    if (spot.row === "head") {
      if (draft.trim() && draft !== column.title) save({ ...local, columns: local.columns.map((each) => (each.id === column.id ? { ...each, title: draft.trim() } : each)) });
      return;
    }
    const row = local.rows.find((each) => each.id === spot.row);
    if (!row || draft === cellText(row, column.id)) return;
    save({ ...local, rows: local.rows.map((each) => (each.id === row.id ? { ...each, cells: { ...each.cells, [column.id]: typedCell(draft, column.type) } } : each)) });
  };
  const close = () => {
    turn.current++;
    setSpot(undefined);
  };
  /** Enter goes down a row, Tab across a column; Escape leaves the cell as it was. */
  const move = (rows: number, columns: number) => {
    if (!local || !spot) return;
    commit();
    const order = ["head", ...local.rows.map((row) => row.id)];
    const row = order[Math.max(0, Math.min(order.length - 1, order.indexOf(spot.row) + rows))]!;
    const at = local.columns.findIndex((column) => column.id === spot.column) + columns;
    const column = local.columns[Math.max(0, Math.min(local.columns.length - 1, at))]!.id;
    if (row === spot.row && column === spot.column) close();
    else open({ row, column });
  };
  /** Cells copied from a spreadsheet (tab-separated lines), from the chosen cell on; rows and columns added as needed. */
  const paste = (text: string) => {
    if (!local || !spot || spot.row === "head") return false;
    let grid: string[][];
    try {
      grid = parseDelimited(text.replace(/\r?\n$/, ""), "\t");
    } catch {
      return false;
    }
    if (grid.length < 2 && grid[0]!.length < 2) return false;
    const startColumn = local.columns.findIndex((column) => column.id === spot.column);
    const startRow = local.rows.findIndex((row) => row.id === spot.row);
    const columns = [...local.columns];
    const width = Math.max(...grid.map((line) => line.length));
    while (columns.length < Math.min(TABLE_LIMITS.columns, startColumn + width)) columns.push({ id: freshId(), title: t("canvas.newColumn", { index: columns.length + 1 }), type: "text" });
    const rows = [...local.rows];
    while (rows.length < Math.min(TABLE_LIMITS.rows, startRow + grid.length)) rows.push({ id: freshId(), cells: {} });
    grid.forEach((line, down) => {
      const row = rows[startRow + down];
      if (!row) return;
      const cells = { ...row.cells };
      line.forEach((value, across) => {
        const column = columns[startColumn + across];
        if (column) cells[column.id] = typedCell(value, column.type);
      });
      rows[startRow + down] = { ...row, cells };
    });
    close();
    save({ ...local, columns, rows });
    return true;
  };
  const csvInput = useRef<HTMLInputElement>(null);
  const importCsv = async (file: File) => {
    close();
    await change([{ op: "table", id: node.id, csv: await file.text() }]);
  };
  const rename = () => {
    const next = name.trim();
    if (!next) setName(title);
    else if (next !== title) void change([{ op: "table", id: node.id, title: next }]);
  };

  const shown = local?.rows.slice(0, SHOWN_ROWS) ?? [];
  const width = 38 + (local?.columns.reduce((sum, column) => sum + (column.width ?? 160), 0) ?? 0);
  const mine = turn.current;
  const editor = (label: string) => (
    <input
      ref={cellInput}
      className="nodrag"
      aria-label={label}
      value={draft}
      maxLength={10_000}
      onChange={(event) => setDraft(event.target.value)}
      onPaste={(event) => {
        if (paste(event.clipboardData.getData("text/plain"))) event.preventDefault();
      }}
      onBlur={() => {
        if (mine !== turn.current) return;
        commit();
        close();
      }}
      onKeyDown={(event) => {
        if (isComposing(event)) return;
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          move(event.key === "Enter" ? (event.shiftKey ? -1 : 1) : 0, event.key === "Tab" ? (event.shiftKey ? -1 : 1) : 0);
        } else if (event.key === "Escape") close();
      }}
    />
  );
  return (
    <div className={`canvas-node canvas-text-node canvas-table-node${selected ? " is-selected" : ""}`}>
      <Resizer node={node} selected={selected} />
      <div className="canvas-text-output">
        <header className="canvas-media-node-label canvas-node-label is-document">
          <Columns2 size={14} aria-hidden="true" />
          {editable && selected ? (
            <input
              ref={titleInput}
              className="canvas-document-title nodrag"
              aria-label={t("canvas.tableTitle")}
              value={name}
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
              onBlur={rename}
              onKeyDown={(event) => {
                if (isComposing(event)) return;
                if (event.key === "Enter") event.currentTarget.blur();
                else if (event.key === "Escape") {
                  setName(title);
                  requestAnimationFrame(() => titleInput.current?.blur());
                }
              }}
            />
          ) : (
            <span title={title}>{title}</span>
          )}
        </header>
        {!local ? (
          <p className="canvas-table-empty">{t("canvas.tableMissing")}</p>
        ) : (
          <div className={`canvas-table-scroll${selected ? " nowheel" : ""}`} role="region" aria-label={t("canvas.tableLabel", { title })}>
            <table style={{ width }}>
              <colgroup>
                <col style={{ width: 38 }} />
                {local.columns.map((column) => (
                  <col key={column.id} style={{ width: column.width ?? 160 }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th aria-label={t("canvas.tableRows")} />
                  {local.columns.map((column) => {
                    const here = spot?.row === "head" && spot.column === column.id;
                    return (
                      <th key={column.id} scope="col" className={here ? "is-editing" : undefined} onClick={editable && selected && !here ? () => open({ row: "head", column: column.id }) : undefined}>
                        {here ? editor(t("canvas.columnTitle")) : column.title}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {shown.map((row, index) => (
                  <tr key={row.id} className={spot?.row === row.id ? "is-current" : undefined}>
                    <th scope="row" className="canvas-table-row-number">
                      {index + 1}
                    </th>
                    {local.columns.map((column) => {
                      const here = spot?.row === row.id && spot.column === column.id;
                      return (
                        <td key={column.id} className={`${here ? "is-editing" : ""}${column.type === "number" ? " is-number" : ""}`.trim() || undefined} onClick={editable && selected && !here ? () => open({ row: row.id, column: column.id }) : undefined}>
                          {here ? editor(t("canvas.cellLabel", { row: index + 1, column: column.title })) : cellText(row, column.id)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {!local.rows.length && <p className="canvas-table-empty">{t("canvas.tableNoRows")}</p>}
            {local.rows.length > SHOWN_ROWS && <p className="canvas-table-empty">{t("canvas.tableMoreRows", { count: local.rows.length - SHOWN_ROWS })}</p>}
          </div>
        )}
        {editable && local && (
          <footer className={`canvas-document-footer canvas-table-footer nodrag${selected ? "" : " is-hidden"}`}>
            <button type="button" disabled={local.rows.length >= 1000} onClick={() => save({ ...local, rows: [...local.rows, { id: freshId(), cells: {} }] })}>
              <Plus size={14} aria-hidden="true" />
              <span>{t("canvas.addRow")}</span>
            </button>
            <button type="button" disabled={local.columns.length >= 100} onClick={() => save({ ...local, columns: [...local.columns, { id: freshId(), title: t("canvas.newColumn", { index: local.columns.length + 1 }), type: "text" }] })}>
              <Plus size={14} aria-hidden="true" />
              <span>{t("canvas.addColumn")}</span>
            </button>
            <button type="button" title={t("canvas.importCsvHint")} onClick={() => csvInput.current?.click()}>
              <Upload size={14} aria-hidden="true" />
              <span>{t("canvas.importCsv")}</span>
            </button>
            <button type="button" onClick={() => download(new Blob([csvOf(local)], { type: "text/csv" }), `${title}.csv`)}>
              <Download size={14} aria-hidden="true" />
              <span>{t("canvas.exportCsv")}</span>
            </button>
            <input
              ref={csvInput}
              type="file"
              accept=".csv,.tsv,text/csv,text/tab-separated-values"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void importCsv(file);
              }}
            />
            {spot && spot.row !== "head" && (
              <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => (close(), save({ ...local, rows: local.rows.filter((row) => row.id !== spot.row) }))}>
                <Trash2 size={14} aria-hidden="true" />
                <span>{t("canvas.removeRow")}</span>
              </button>
            )}
            {spot && local.columns.length > 1 && (
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  close();
                  save({ ...local, columns: local.columns.filter((column) => column.id !== spot.column), rows: local.rows.map((row) => ({ ...row, cells: Object.fromEntries(Object.entries(row.cells).filter(([id]) => id !== spot.column)) })) });
                }}
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>{t("canvas.removeColumn")}</span>
              </button>
            )}
          </footer>
        )}
      </div>
      {handles}
    </div>
  );
});
