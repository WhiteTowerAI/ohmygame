// Tables on the canvas, kept as the OhMyGame app keeps them: .ohmygame/canvas/tables/<id>.json holds the title, the columns
// (each with an id, a title and a type: text, number or true/false) and the rows (each with an id and its cells by
// column id); .ohmygame/canvas/index.json lists each table's id and title. A table node's data names its table (`tableId`).
// Agents give a table as column titles and rows of cells; ids are made here, and kept for what stays.
import { randomUUID } from "node:crypto";
import type { CanvasCell, CanvasTable } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";

export const MAX_ROWS = 1000;
export const MAX_COLUMNS = 100;
const MAX_CELL = 10_000;
const MAX_TITLE = 200;
const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const TYPES = new Set(["text", "number", "boolean"]);

type Column = CanvasTable["columns"][number];
type Row = CanvasTable["rows"][number];

const fail = (message: string) => new EngineError("invalid_input", message);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `value` is a table file the app would read. */
export function isTable(value: unknown): value is CanvasTable {
  if (!isObject(value) || value.version !== 1 || typeof value.id !== "string" || !ID.test(value.id) || typeof value.title !== "string") return false;
  const { columns, rows } = value;
  if (!Array.isArray(columns) || !columns.length || columns.length > MAX_COLUMNS || !Array.isArray(rows) || rows.length > MAX_ROWS) return false;
  const types = new Map<string, string>();
  for (const column of columns) {
    if (!isObject(column) || typeof column.id !== "string" || !ID.test(column.id) || typeof column.title !== "string" || !TYPES.has(column.type as string) || types.has(column.id)) return false;
    types.set(column.id, column.type as string);
  }
  const rowIds = new Set<string>();
  for (const row of rows) {
    if (!isObject(row) || typeof row.id !== "string" || !ID.test(row.id) || rowIds.has(row.id) || !isObject(row.cells)) return false;
    rowIds.add(row.id);
    for (const [key, cell] of Object.entries(row.cells)) if (!types.has(key) || !fits(cell, types.get(key)!)) return false;
  }
  return true;
}

function fits(cell: unknown, type: string): boolean {
  if (cell === null) return true;
  if (type === "text") return typeof cell === "string" && cell.length <= MAX_CELL;
  if (type === "number") return typeof cell === "number" && Number.isFinite(cell);
  return typeof cell === "boolean";
}

/** The app's new table: three text columns and three empty rows. */
export function newTable(id: string, title: string): CanvasTable {
  return { version: 1, id, title, columns: ["Name", "Value", "Notes"].map((name) => ({ id: randomUUID(), title: name, type: "text" as const })), rows: Array.from({ length: 3 }, () => ({ id: randomUUID(), cells: {} })) };
}

/** A cell as its column takes it: what an agent wrote ("12", "yes") becomes a number or true/false there. */
function cellFor(value: unknown, column: Column, where: string): CanvasCell {
  if (value === null || value === undefined || value === "") return column.type === "text" && value === "" ? "" : null;
  if (column.type === "text") {
    const text = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
    if (text === undefined || text.length > MAX_CELL) throw fail(`${where} is text of at most ${MAX_CELL.toLocaleString("en-US")} characters`);
    return text;
  }
  if (column.type === "number") {
    const number = typeof value === "number" ? value : typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : Number.NaN;
    if (!Number.isFinite(number)) throw fail(`${where} is in the number column "${column.title}"; give a number`);
    return number;
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && /^(true|yes|1)$/i.test(value.trim())) return true;
  if (typeof value === "string" && /^(false|no|0)$/i.test(value.trim())) return false;
  throw fail(`${where} is in the true/false column "${column.title}"; give true or false`);
}

/**
 * `previous` changed as an edit says: `title`; `columns`, each a title or {id?, title, type?, width?} (an id keeps
 * that column, and its cells); `rows`, each a list of cells in column order or {id?, cells} (cells by column id).
 * Columns given without rows keep the rows, with their cells for the columns that stay.
 */
export function changeTable(previous: CanvasTable, edit: { title?: unknown; columns?: unknown; rows?: unknown }): CanvasTable {
  const next: CanvasTable = structuredClone(previous);
  if (edit.title !== undefined) {
    const title = typeof edit.title === "string" ? edit.title.trim() : "";
    if (!title || title.length > MAX_TITLE) throw fail(`A table's title is 1 to ${MAX_TITLE} characters`);
    next.title = title;
  }
  if (edit.columns !== undefined) {
    if (!Array.isArray(edit.columns) || !edit.columns.length || edit.columns.length > MAX_COLUMNS) throw fail(`A table has 1 to ${MAX_COLUMNS} columns`);
    const seen = new Set<string>();
    next.columns = edit.columns.map((given, at): Column => {
      const spec = typeof given === "string" ? { title: given } : isObject(given) ? given : undefined;
      if (!spec || typeof spec.title !== "string" || spec.title.length > MAX_TITLE) throw fail(`Column ${at + 1} is a title or {title, type}`);
      const known = typeof spec.id === "string" ? previous.columns.find((column) => column.id === spec.id) : undefined;
      if (spec.id !== undefined && (typeof spec.id !== "string" || !ID.test(spec.id))) throw fail(`Column ${at + 1}'s id is letters, digits, _ and -`);
      const id = typeof spec.id === "string" ? spec.id : randomUUID();
      if (seen.has(id)) throw fail(`Column ${id} is given twice`);
      seen.add(id);
      const type = spec.type ?? known?.type ?? "text";
      if (!TYPES.has(type as string)) throw fail(`Column ${at + 1}'s type is text, number or boolean`);
      const width = spec.width ?? known?.width;
      if (width !== undefined && (typeof width !== "number" || width < 80 || width > 1200)) throw fail(`Column ${at + 1}'s width is 80 to 1200`);
      return { id, title: spec.title, type: type as Column["type"], ...(width !== undefined ? { width } : {}) };
    });
    // The rows keep the cells of the columns that stay, as their columns now take them (or empty, when they can't).
    for (const row of next.rows) {
      const cells: Row["cells"] = {};
      for (const column of next.columns) {
        if (!Object.hasOwn(row.cells, column.id)) continue;
        try {
          cells[column.id] = cellFor(row.cells[column.id], column, "A cell");
        } catch {
          cells[column.id] = null;
        }
      }
      row.cells = cells;
    }
  }
  if (edit.rows !== undefined) {
    if (!Array.isArray(edit.rows) || edit.rows.length > MAX_ROWS) throw fail(`A table has at most ${MAX_ROWS.toLocaleString("en-US")} rows`);
    const seen = new Set<string>();
    next.rows = edit.rows.map((given, at): Row => {
      const spec = Array.isArray(given) ? { cells: given } : isObject(given) ? given : undefined;
      if (!spec) throw fail(`Row ${at + 1} is a list of cells or {cells}`);
      if (spec.id !== undefined && (typeof spec.id !== "string" || !ID.test(spec.id))) throw fail(`Row ${at + 1}'s id is letters, digits, _ and -`);
      const id = typeof spec.id === "string" ? spec.id : randomUUID();
      if (seen.has(id)) throw fail(`Row ${id} is given twice`);
      seen.add(id);
      const cells: Row["cells"] = {};
      if (Array.isArray(spec.cells)) {
        if (spec.cells.length > next.columns.length) throw fail(`Row ${at + 1} has ${spec.cells.length} cells for ${next.columns.length} columns`);
        spec.cells.forEach((value, index) => (cells[next.columns[index]!.id] = cellFor(value, next.columns[index]!, `Row ${at + 1}, column ${index + 1}`)));
      } else if (isObject(spec.cells)) {
        for (const [key, value] of Object.entries(spec.cells)) {
          const column = next.columns.find((each) => each.id === key);
          if (!column) throw fail(`Row ${at + 1} has a cell for column ${key}, which the table hasn't`);
          cells[key] = cellFor(value, column, `Row ${at + 1}, column "${column.title}"`);
        }
      } else if (spec.cells !== undefined) throw fail(`Row ${at + 1}'s cells are a list or by column id`);
      return { id, cells };
    });
  }
  return next;
}

/** A CSV or a spreadsheet's TSV: rows of fields, with quoted commas, newlines and doubled quotes. */
export function parseDelimited(text: string, delimiter: "," | "\t"): string[][] {
  text = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  const finish = () => {
    row.push(field);
    field = "";
    closed = false;
    if (row.length > MAX_COLUMNS) throw fail(`Tables have at most ${MAX_COLUMNS} columns`);
  };
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[at + 1] === '"') {
        field += '"';
        at++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === delimiter) finish();
    else if (char === "\n" || char === "\r") {
      finish();
      rows.push(row);
      row = [];
      if (char === "\r" && text[at + 1] === "\n") at++;
      if (rows.length > MAX_ROWS + 1) throw fail(`Tables have at most ${MAX_ROWS.toLocaleString("en-US")} rows`);
    } else if (char === '"' && !field && !closed) quoted = true;
    else {
      if (closed) throw fail("Unexpected text after a quoted cell");
      field += char;
    }
    if (field.length > MAX_CELL) throw fail(`Cells have at most ${MAX_CELL.toLocaleString("en-US")} characters`);
  }
  if (quoted) throw fail("A quoted cell is missing its closing quote");
  if (field || row.length || closed || !rows.length) {
    finish();
    rows.push(row);
  }
  if (rows.length > MAX_ROWS + 1) throw fail(`Tables have at most ${MAX_ROWS.toLocaleString("en-US")} rows`);
  return rows;
}

/** A CSV's or TSV's first row as the column titles and the rest as text rows, as the app imports one. */
export function tableFromDelimited(text: string, delimiter: "," | "\t"): { columns: string[]; rows: string[][] } {
  const [header = [], ...data] = parseDelimited(text, delimiter);
  const count = Math.max(1, header.length, ...data.map((row) => row.length));
  return { columns: Array.from({ length: count }, (_, at) => header[at]?.slice(0, MAX_TITLE) || `Column ${at + 1}`), rows: data.map((row) => Array.from({ length: count }, (_, at) => row[at] ?? "")) };
}

/** A table for an agent to read: its size, then a tab-separated header and up to `limit` rows. */
export function tableText(table: CanvasTable, limit = 50): string[] {
  const clean = (cell: CanvasCell | undefined) => String(cell ?? "").replace(/[\t\r\n]+/g, " ");
  const lines = [`${table.columns.length} column${table.columns.length === 1 ? "" : "s"} × ${table.rows.length} row${table.rows.length === 1 ? "" : "s"}:`];
  lines.push(table.columns.map((column) => `${clean(column.title)}${column.type === "text" ? "" : ` (${column.type})`}`).join("\t"));
  for (const row of table.rows.slice(0, limit)) lines.push(table.columns.map((column) => clean(row.cells[column.id])).join("\t"));
  if (table.rows.length > limit) lines.push(`… ${table.rows.length - limit} more rows`);
  return lines;
}
