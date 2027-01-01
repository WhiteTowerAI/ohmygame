// The canvas's board menu, as OhMyGame's: pick a board, make one, and from each board's "…" rename, move or
// delete it (`omg canvas boards`). The board list comes back by `canvas.changed`, as every canvas change does.
import type { EngineClient } from "@omg/client";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { ArrowDown, ArrowUp, Check, ChevronDown, Layers3, MoreHorizontal, Pencil, Plus, Trash2 } from "../icons.ts";
import { Button, Dialog, Input, MenuAtPoint, Popover, useConfirm } from "../ui/index.ts";

export interface BoardOption {
  id: string;
  name: string;
}

/** A board's name as people read it: OhMyGame names a new board "Untitled" in its files. */
export const boardName = (name: string) => (name === "Untitled" ? t("canvas.untitledBoard") : name);

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

export function BoardMenu({ client, boards, current, readOnly = false, onPick, onFailed }: {
  client: EngineClient;
  boards: BoardOption[];
  current?: string;
  readOnly?: boolean;
  /** Shows a board; undefined for the first. */
  onPick: (id: string | undefined) => void;
  onFailed: (cause: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<{ id: string; point: { x: number; y: number } }>();
  const [naming, setNaming] = useState<{ id?: string; name: string }>();
  const [editingCurrent, setEditingCurrent] = useState(false);
  const [inlineName, setInlineName] = useState("");
  const inlineCancelled = useRef(false);
  const inlineCommitted = useRef(false);
  const [confirm, confirmDialog] = useConfirm();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const shown = current ? boards.find((board) => board.id === current) : undefined;
  const shownName = shown ? boardName(shown.name) : t("canvas.untitledBoard");
  const change = async (input: Record<string, unknown>) => (await client.run("canvas_boards", input)).data as { board: string };

  useEffect(() => {
    setEditingCurrent(false);
  }, [current]);

  const startInlineRename = () => {
    if (readOnly) return;
    setOpen(false);
    setOptions(undefined);
    inlineCancelled.current = false;
    inlineCommitted.current = false;
    setInlineName(shownName);
    setEditingCurrent(true);
  };

  const finishInlineRename = (raw?: string) => {
    setEditingCurrent(false);
    const next = raw?.trim();
    if (!next || next === shownName) return;
    if (current && shown) {
      void change({ board: current, rename: next }).catch(onFailed);
    } else {
      void change({ add: next })
        .then((created) => onPick(created.board))
        .catch(onFailed);
    }
  };

  // As the app's menus: the chosen board has focus, and the arrow keys go through the rows.
  useEffect(() => {
    if (open) requestAnimationFrame(() => (list.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? list.current?.querySelector("button"))?.focus());
  }, [open]);
  const arrows = (event: KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  };

  const move = (id: string, direction: "up" | "down") => void change({ board: id, move: direction }).catch(onFailed);
  const remove = async (id: string) => {
    const board = boards.find((option) => option.id === id);
    if (!board) return;
    const sure = await confirm({ title: t("canvas.deleteBoard"), description: t("canvas.confirmDeleteBoard", { name: boardName(board.name) }), confirmLabel: t("canvas.delete"), danger: true });
    if (!sure) return;
    try {
      await change({ board: id, remove: true });
      if (id === current) onPick(undefined);
    } catch (cause) {
      onFailed(cause);
    }
  };
  const at = options ? boards.findIndex((board) => board.id === options.id) : -1;
  const inlineInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editingCurrent && !readOnly) inlineInputRef.current?.select();
  }, [editingCurrent, readOnly]);

  return (
    <>
      <div className="canvas-board-control">
        {editingCurrent && !readOnly ? (
          <div className="canvas-board-button is-editing">
            <Layers3 size="sm" aria-hidden="true" />
            <input
              ref={inlineInputRef}
              className="canvas-board-rename"
              aria-label={t("canvas.renameBoard")}
              placeholder={t("canvas.boardName")}
              autoFocus
              maxLength={120}
              spellCheck={false}
              value={inlineName}
              onChange={(event) => setInlineName(event.target.value)}
              onBlur={(event) => {
                if (inlineCommitted.current) return;
                inlineCommitted.current = true;
                finishInlineRename(inlineCancelled.current ? undefined : event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (isComposing(event)) return;
                if (event.key !== "Enter" && event.key !== "Escape") return;
                event.preventDefault();
                if (event.key === "Escape") inlineCancelled.current = true;
                event.currentTarget.blur();
              }}
            />
          </div>
        ) : (
          <>
            <button
              ref={trigger}
              type="button"
              className="canvas-board-button"
              aria-label={`${t("canvas.board")}: ${shownName}`}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
            >
              <Layers3 size="sm" aria-hidden="true" />
              <span
                className="canvas-board-name"
                onDoubleClick={
                  !readOnly
                    ? (event) => {
                        event.stopPropagation();
                        startInlineRename();
                      }
                    : undefined
                }
              >
                {shownName}
              </span>
              <ChevronDown size="sm" aria-hidden="true" />
            </button>
            {!readOnly && (
              <button
                type="button"
                className="canvas-board-edit"
                aria-label={t("canvas.renameBoard")}
                data-tooltip={t("canvas.renameBoard")}
                onClick={startInlineRename}
              >
                <Pencil size="xs" aria-hidden="true" />
              </button>
            )}
          </>
        )}
      </div>
      <Popover open={open} onClose={() => setOpen(false)} anchor={trigger} className="ui-popover-menu canvas-board-menu">
        <div ref={list} className="ui-menu" role="menu" aria-label={t("canvas.board")} onKeyDown={arrows}>
          {boards.length ? (
            boards.map((board) => (
              <div className="canvas-board-row" key={board.id}>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={board.id === current}
                  className="ui-menu-item"
                  onClick={() => {
                    setOpen(false);
                    if (board.id !== current) onPick(board.id);
                  }}
                >
                  <span className="ui-menu-label">{boardName(board.name)}</span>
                  {board.id === current ? <Check size="sm" className="ui-menu-check" aria-hidden="true" /> : null}
                </button>
                {!readOnly && (
                  <button
                    type="button"
                    role="menuitem"
                    className="ui-menu-item canvas-board-options"
                    aria-label={t("canvas.boardOptions", { name: boardName(board.name) })}
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      setOpen(false);
                      setOptions({ id: board.id, point: { x: rect.left, y: rect.bottom + 4 } });
                    }}
                  >
                    <MoreHorizontal size="sm" />
                  </button>
                )}
              </div>
            ))
          ) : (
            <div className="canvas-board-row">
              <button type="button" role="menuitemradio" aria-checked="true" className="ui-menu-item" onClick={() => setOpen(false)}>
                <span className="ui-menu-label">{shownName}</span>
                <Check size="sm" className="ui-menu-check" aria-hidden="true" />
              </button>
            </div>
          )}
          {!readOnly && (
            <>
              <div className="ui-menu-separator" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="ui-menu-item"
                onClick={startInlineRename}
              >
                <span className="ui-menu-icon" aria-hidden="true">
                  <Pencil size="sm" />
                </span>
                <span className="ui-menu-label">{t("canvas.renameBoard")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="ui-menu-item"
                onClick={() => {
                  setOpen(false);
                  setNaming({ name: "" });
                }}
              >
                <span className="ui-menu-icon" aria-hidden="true">
                  <Plus size="sm" />
                </span>
                <span className="ui-menu-label">{t("canvas.newBoard")}</span>
              </button>
            </>
          )}
        </div>
      </Popover>
      {!readOnly && (
        <MenuAtPoint
          point={options?.point}
          onClose={() => setOptions(undefined)}
          items={
            options && at >= 0
              ? [
                  { label: t("canvas.rename"), icon: <Pencil size="sm" />, onSelect: () => setNaming({ id: options.id, name: boardName(boards[at]!.name) }) },
                  { label: t("canvas.moveUp"), icon: <ArrowUp size="sm" />, disabled: at === 0, onSelect: () => move(options.id, "up") },
                  { label: t("canvas.moveDown"), icon: <ArrowDown size="sm" />, disabled: at === boards.length - 1, onSelect: () => move(options.id, "down") },
                  "separator",
                  { label: t("canvas.deleteBoard"), icon: <Trash2 size="sm" />, danger: true, disabled: boards.length === 1, onSelect: () => void remove(options.id) },
                ]
              : []
          }
        />
      )}
      {naming && (
        <NameDialog
          initial={naming.name}
          title={t(naming.id ? "canvas.renameBoard" : "canvas.newBoard")}
          onClose={() => setNaming(undefined)}
          onSave={async (name) => {
            if (!naming.id) onPick((await change({ add: name })).board);
            // The field shows "Untitled" in the page's language: saved unchanged, the stored name stays.
            else if (name !== naming.name) await change({ board: naming.id, rename: name });
          }}
        />
      )}
      {confirmDialog}
    </>
  );
}

/** Single-field naming dialog for canvas boards. */
export function NameDialog({
  initial,
  title,
  maxLength = 120,
  onClose,
  onSave,
}: {
  initial: string;
  title: string;
  maxLength?: number;
  onClose: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  const formId = useId();
  const errorId = `${formId}-error`;
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const fieldRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    fieldRef.current?.select();
  }, []);
  const typed = name.trim();
  const save = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await onSave(typed);
      onClose();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="sm"
      title={title}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy || !typed}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          if (typed) void save();
        }}
      >
        <div className="ui-field">
          <div className="ui-field-control">
            <Input
              ref={fieldRef}
              aria-label={t("canvas.boardName")}
              placeholder={t("canvas.boardName")}
              aria-describedby={failed ? errorId : undefined}
              aria-invalid={failed ? true : undefined}
              maxLength={maxLength}
              value={name}
              onChange={(event) => setName(event.target.value)}
              spellCheck={false}
            />
            {failed ? (
              <p id={errorId} className="ui-field-error">
                {failed}
              </p>
            ) : null}
          </div>
        </div>
      </form>
    </Dialog>
  );
}
