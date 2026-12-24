// The Browser panel: the project's tab of the engine's browser (browser/module.ts), the same one agents browse with.
// It shows the tab's frames and sends the person's clicks, scrolls and keys back; typing goes through a hidden text
// field so input methods and pasting work. Its address bar opens pages.
import type { EngineClient } from "@omg/client";
import type { BrowserChangedEvent } from "@omg/protocol";
import { type ChangeEvent, type DragEvent, type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { copyText } from "../clipboard.ts";
import { onEvents, onResync, upload } from "../engine.ts";
import { GameIcon } from "../game-icon.tsx";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { ArrowLeft, ArrowRight, Copy, ExternalLink, FolderOpen, MoreHorizontal, RefreshCw, Trash2, Upload, X } from "../icons.ts";
import { Button, DropdownMenu, Empty, IconButton, useConfirm, useToast } from "../ui/index.ts";

type State = Omit<BrowserChangedEvent, "project">;
type Input = { type: string } & Record<string, unknown>;

/** Flattens a chunk queue into a single `Uint8Array` only once a full frame has arrived (O(N) vs O(k²)). */
function concatChunks(chunks: Uint8Array<ArrayBuffer>[], totalBytes: number): Uint8Array<ArrayBuffer> {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Keys the page gets as presses; other single characters arrive as text through the hidden field. */
const PRESSED = new Set(["Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

export function BrowserPanel({ root, client }: { root: string; client: EngineClient }) {
  const [state, setState] = useState<State>({ open: false });
  const [address, setAddress] = useState("");
  const [editing, setEditing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [hidden, setHidden] = useState(() => document.hidden);
  const [hasFrame, setHasFrame] = useState(false);
  const [streamKey, setStreamKey] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const view = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLImageElement>(null);
  const typing = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pickedFor = useRef<{ id: string; pageId: string; multiple: boolean; directory: boolean } | undefined>(undefined);
  const pendingInputs = useRef<Input[]>([]);
  const flushing = useRef(false);
  const lastErrorAt = useRef(0);
  const lastSize = useRef<{ width: number; height: number } | undefined>(undefined);
  const liveEventSeen = useRef(false);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();

  // Inputs go one after another (coalesced into a batch when queued) so a press arrives before its release.
  const flushInputs = () => {
    if (flushing.current || !pendingInputs.current.length) return;
    flushing.current = true;
    const batch = pendingInputs.current.splice(0, 32);
    const payload = batch.length === 1 ? batch[0]! : { batch };
    void client
      .run("browser_input", payload)
      .catch((cause: unknown) => {
        const now = Date.now();
        if (now - lastErrorAt.current > 4_000) {
          lastErrorAt.current = now;
          toast({ title: t("panels.browser"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
        }
      })
      .finally(() => {
        flushing.current = false;
        if (pendingInputs.current.length) flushInputs();
      });
  };
  const send = (input: Input) => {
    // Collapse consecutive move or resize events already waiting in the queue.
    const prev = pendingInputs.current.at(-1);
    if (prev && prev.type === input.type && (input.type === "move" || input.type === "resize")) {
      pendingInputs.current[pendingInputs.current.length - 1] = input;
    } else {
      pendingInputs.current.push(input);
    }
    flushInputs();
  };

  useEffect(() => {
    let alive = true;
    liveEventSeen.current = false;
    const loadState = () =>
      void client.run("browser_state").then(
        (result) => {
          if (alive && !liveEventSeen.current) setState(result.data as State);
        },
        () => {},
      );
    loadState();
    const stop = onEvents((event) => {
      if (event.type !== "browser.changed") return;
      const { project, ...changed } = event.data as BrowserChangedEvent;
      if (project === root) {
        liveEventSeen.current = true;
        setState(changed);
      }
    });
    const stopResync = onResync(() => {
      liveEventSeen.current = false;
      loadState();
      setStreamKey((count) => count + 1);
    });
    const onVisibility = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      pendingInputs.current.length = 0;
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
      stopResync();
    };
  }, [client, root]);
  const streaming = Boolean(state.open && size && !hidden);
  // Frames come through fetch rather than as the <img>'s own src: WebKit keeps an <img>'s stream open after it gets a
  // new src or goes, and six held at once leave the page no connection for anything else. Aborting closes it.
  useEffect(() => {
    const image = frame.current;
    setHasFrame(false);
    if (!streaming || !image) return;
    const stop = new AbortController();
    let shown: string | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const show = (jpeg: Uint8Array<ArrayBuffer>) => {
      const previous = shown;
      shown = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
      image.src = shown;
      setHasFrame(true);
      if (previous) URL.revokeObjectURL(previous);
    };
    void (async () => {
      try {
        const response = await fetch(`/v1/browser-frames?${new URLSearchParams({ project: root })}`, { signal: stop.signal });
        const reader = response.ok ? response.body?.getReader() : undefined;
        let chunks: Uint8Array<ArrayBuffer>[] = [];
        let bufferedBytes = 0;
        let expectedLength = -1;
        const readLengthHeader = (): number => {
          const head = concatChunks(chunks, bufferedBytes);
          chunks = [head];
          return new DataView(head.buffer, head.byteOffset, 4).getUint32(0);
        };
        while (reader) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          bufferedBytes += value.length;
          // Each frame comes after its 4-byte length; assemble only once a full frame is buffered, keeping only the latest.
          if (expectedLength === -1 && bufferedBytes >= 4) expectedLength = readLengthHeader();
          if (expectedLength === -1 || bufferedBytes < 4 + expectedLength) continue;
          const flat = concatChunks(chunks, bufferedBytes);
          let offset = 0;
          let latest: Uint8Array<ArrayBuffer> | undefined;
          while (flat.length - offset >= 4) {
            const length = new DataView(flat.buffer, flat.byteOffset + offset, 4).getUint32(0);
            if (flat.length - offset < 4 + length) {
              expectedLength = length;
              break;
            }
            latest = flat.subarray(offset + 4, offset + 4 + length);
            offset += 4 + length;
            expectedLength = -1;
          }
          if (offset < flat.length) {
            // Copy remaining partial frame into a right-sized buffer so the larger frame buffer can be GC'd.
            const remainder = flat.slice(offset);
            chunks = [remainder];
            bufferedBytes = remainder.length;
          } else {
            chunks = [];
            bufferedBytes = 0;
          }
          if (latest) show(latest);
        }
      } catch {
        // Aborted, or the engine went: the latter tries again below.
      }
      if (!stop.signal.aborted) retry = setTimeout(() => setStreamKey((count) => count + 1), 1000);
    })();
    return () => {
      stop.abort();
      clearTimeout(retry);
      if (shown) URL.revokeObjectURL(shown);
    };
  }, [streaming, root, streamKey]);
  const url = state.url && state.url !== "about:blank" ? state.url : undefined;
  useEffect(() => {
    if (!editing) setAddress(url ?? "");
  }, [url, editing]);
  // The page shows at the panel's size; frames only stream while the panel is in sight.
  useEffect(() => {
    const element = view.current;
    if (!element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let measured = false;
    const apply = (width: number, height: number) => {
      measured = true;
      setSize((current) => (current?.width === width && current.height === height ? current : { width, height }));
    };
    const sizes = new ResizeObserver(([entry]) => {
      const width = Math.min(3840, Math.round(entry!.contentRect.width));
      const height = Math.min(2160, Math.round(entry!.contentRect.height));
      clearTimeout(timer);
      if (width < 200 || height < 150) {
        measured = false;
        return setSize(undefined);
      }
      if (!measured) return apply(width, height);
      timer = setTimeout(() => apply(width, height), 80);
    });
    sizes.observe(element);
    return () => {
      clearTimeout(timer);
      sizes.disconnect();
    };
  }, []);
  // Resize the tab to the panel unless an agent pinned a specific viewport; user panel resizes still take effect.
  useEffect(() => {
    if (!size || !state.open) return;
    const changed = lastSize.current && (lastSize.current.width !== size.width || lastSize.current.height !== size.height);
    lastSize.current = size;
    if (state.viewportPinned && !changed) return;
    send({ type: "resize", ...size });
  }, [size?.width, size?.height, state.open, state.viewportPinned]);

  const go = async (typed: string) => {
    if (!typed.trim()) return;
    setOpening(true);
    setEditing(false);
    try {
      await client.run("browser_open", { url: typed.trim(), snapshot: "none", ready: "dom", ...(size ? { width: size.width, height: size.height } : {}) });
    } catch (cause) {
      toast({ title: t("browser.openFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
    } finally {
      setOpening(false);
    }
  };

  /**
   * Where on the page a pointer is, in its CSS pixels. Frames arrive at Retina (2x) resolution for the tab's current
   * viewport (`state.viewport`) and fit inside the panel via `object-fit: contain`.
   */
  const pointAt = (event: { clientX: number; clientY: number }) => {
    const image = frame.current;
    const box = image?.getBoundingClientRect();
    if (!image || !box || !image.naturalWidth) return { x: 0, y: 0 };
    const pageW = state.viewport?.width ?? image.naturalWidth;
    const pageH = state.viewport?.height ?? image.naturalHeight;
    const scale = Math.min(box.width / pageW, box.height / pageH);
    if (!scale) return { x: 0, y: 0 };
    return {
      x: Math.min(pageW, Math.max(0, Math.round((event.clientX - box.left) / scale))),
      y: Math.min(pageH, Math.max(0, Math.round((event.clientY - box.top) / scale))),
    };
  };
  const button = (event: PointerEvent) => (event.button === 2 ? "right" : event.button === 1 ? "middle" : "left");
  const moved = useRef(0);
  const pressed = useRef(false);
  // A finger: a tap clicks, a drag scrolls the page, as on a phone's own browser.
  const touch = useRef<{ startX: number; startY: number; lastX: number; lastY: number; far: boolean } | undefined>(undefined);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!hasFrame) return;
    event.preventDefault();
    typing.current?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    pressed.current = true;
    if (event.pointerType === "touch") {
      touch.current = { startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, far: false };
      return;
    }
    send({ type: "down", ...pointAt(event), button: button(event), clicks: Math.min(3, Math.max(1, event.detail || 1)) });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const finger = touch.current;
    if (finger) {
      finger.far ||= Math.hypot(event.clientX - finger.startX, event.clientY - finger.startY) > 8;
      if (finger.far) scroll(event, finger.lastX - event.clientX, finger.lastY - event.clientY);
      finger.lastX = event.clientX;
      finger.lastY = event.clientY;
      return;
    }
    // Dragging only: hovering would send a request for every move.
    if (!pressed.current || Date.now() - moved.current < 50) return;
    moved.current = Date.now();
    send({ type: "move", ...pointAt(event) });
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!pressed.current) return;
    pressed.current = false;
    const finger = touch.current;
    touch.current = undefined;
    if (finger) return void (!finger.far && send({ type: "click", ...pointAt(event) }));
    send({ type: "up", ...pointAt(event), button: button(event) });
  };
  const onPointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (!pressed.current) return;
    pressed.current = false;
    const finger = touch.current;
    touch.current = undefined;
    if (!finger) send({ type: "up", ...pointAt(event), button: button(event) });
  };
  // Wheel turns and finger drags gather for a moment and go as one scroll.
  const wheel = useRef<{ dx: number; dy: number; x: number; y: number; timer?: ReturnType<typeof setTimeout> }>({ dx: 0, dy: 0, x: 0, y: 0 });
  const scroll = (at: { clientX: number; clientY: number }, dx: number, dy: number) => {
    const gathered = wheel.current;
    Object.assign(gathered, pointAt(at), { dx: gathered.dx + dx, dy: gathered.dy + dy });
    gathered.timer ??= setTimeout(() => {
      send({ type: "wheel", x: gathered.x, y: gathered.y, dx: Math.round(gathered.dx), dy: Math.round(gathered.dy) });
      wheel.current = { dx: 0, dy: 0, x: 0, y: 0 };
    }, 60);
  };
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;
  useEffect(() => {
    const element = view.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      scrollRef.current(event, event.deltaX, event.deltaY);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", onWheel);
      clearTimeout(wheel.current.timer);
      wheel.current = { dx: 0, dy: 0, x: 0, y: 0 };
    };
  }, [state?.open]);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing(event)) return;
    // Allow Tab to reach the overlaid file-chooser controls by keyboard when a chooser is active.
    if (event.key === "Tab" && state.fileChooser) return;
    const modifiers = [event.ctrlKey && "Control", event.altKey && "Alt", event.metaKey && "Meta", event.shiftKey && "Shift"].filter(Boolean) as string[];
    // Pasting goes through the field as text; other shortcuts (select all, undo) go to the page.
    const chord = (event.ctrlKey || event.metaKey) && event.key.length === 1 && event.key.toLowerCase() !== "v";
    if (PRESSED.has(event.key) || chord) {
      event.preventDefault();
      send({ type: "key", key: [...modifiers.filter((each) => each !== "Shift" || !chord), event.key.length === 1 ? event.key.toUpperCase() : event.key].join("+") });
    }
  };
  const onTyped = () => {
    const field = typing.current;
    if (!field || !field.value) return;
    send({ type: "text", text: field.value });
    field.value = "";
  };

  const chooser = state.fileChooser;
  useEffect(() => {
    const input = fileInput.current as (HTMLInputElement & { webkitdirectory?: boolean }) | null;
    if (input) input.webkitdirectory = Boolean(chooser?.directory);
    if (!chooser) setDragOver(false);
    if (pickedFor.current && pickedFor.current.id !== chooser?.id) pickedFor.current = undefined;
  }, [chooser?.id, chooser?.directory]);

  const submitFiles = async (selected: File[], target: { id: string; pageId: string; multiple: boolean; directory: boolean }) => {
    if (uploading || !selected.length) return;
    const files = !target.directory && !target.multiple ? selected.slice(0, 1) : selected;
    setUploading(true);
    try {
      const staged: { path: string; name: string; relativePath?: string; mimeType?: string }[] = Array.from({ length: files.length });
      let cursor = 0;
      let failed = false;
      const workers = Array.from({ length: Math.min(4, files.length) }, async () => {
        while (!failed && cursor < files.length) {
          const index = cursor++;
          const file = files[index]!;
          const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath?.trim();
          try {
            const storedPath = await upload(file, file.name);
            staged[index] = {
              path: storedPath,
              name: file.name || "upload",
              ...(target.directory && rel ? { relativePath: rel } : {}),
              ...(file.type ? { mimeType: file.type } : {}),
            };
          } catch (cause) {
            failed = true;
            throw cause;
          }
        }
      });
      await Promise.all(workers);
      await client.run("browser_input", {
        type: "upload",
        chooserId: target.id,
        pageId: target.pageId,
        uploads: staged,
      });
    } catch (cause) {
      toast({ title: t("browser.uploadFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
    } finally {
      setUploading(false);
    }
  };

  const onFilePicked = (event: ChangeEvent<HTMLInputElement>) => {
    const picked = event.currentTarget.files ? [...event.currentTarget.files] : [];
    event.currentTarget.value = "";
    const target = pickedFor.current;
    pickedFor.current = undefined;
    // Never forward files picked for an earlier chooser into a different chooser that opened while the OS dialog was up.
    if (!picked.length || !target || !chooser || chooser.id !== target.id || chooser.pageId !== target.pageId) return;
    void submitFiles(picked, target);
  };

  const cancelChooser = () => {
    if (!chooser || uploading) return;
    pickedFor.current = undefined;
    void client.run("browser_input", { type: "cancelChooser", chooserId: chooser.id }).catch(() => {});
  };

  const canDropFile = Boolean(chooser && !chooser.directory && !uploading);
  const onDragOver = (event: DragEvent<HTMLElement>) => {
    if (!canDropFile || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDragOver(true);
  };
  const onDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false);
  };
  const onDrop = (event: DragEvent<HTMLElement>) => {
    if (!canDropFile || !chooser) return;
    const dropped = [...event.dataTransfer.files];
    if (!dropped.length) return;
    event.preventDefault();
    setDragOver(false);
    void submitFiles(dropped, { id: chooser.id, pageId: chooser.pageId, multiple: chooser.multiple, directory: chooser.directory });
  };

  const chooserAccept = chooser?.accept && !/[\r\n\0]/.test(chooser.accept) ? chooser.accept : undefined;
  const chooserPrompt = chooser
    ? chooser.directory
      ? t("browser.chooseFolderPrompt", { origin: chooser.origin })
      : chooser.multiple
        ? t("browser.chooseFilesPrompt", { origin: chooser.origin })
        : t("browser.chooseFilePrompt", { origin: chooser.origin })
    : "";
  const chooserButton = chooser
    ? uploading
      ? t("browser.uploading")
      : chooser.directory
        ? t("browser.chooseFolder")
        : chooser.multiple
          ? t("browser.chooseFiles")
          : t("browser.chooseFile")
    : "";

  return (
    <section className="browser-pane" aria-label={t("panels.browser")}>
      <form
        className="browser-bar"
        onSubmit={(event) => {
          event.preventDefault();
          void go(address);
        }}
      >
        <IconButton size="sm" label={t("browser.back")} disabled={!state.canGoBack} onClick={() => send({ type: "back" })}>
          <ArrowLeft size="md" />
        </IconButton>
        <IconButton size="sm" label={t("browser.forward")} disabled={!state.open} onClick={() => send({ type: "forward" })}>
          <ArrowRight size="md" />
        </IconButton>
        <IconButton size="sm" label={t("browser.reload")} disabled={!state.open} onClick={() => send({ type: "reload" })}>
          <RefreshCw size="md" />
        </IconButton>
        <input
          className="browser-address"
          aria-label={t("browser.address")}
          placeholder={t("browser.addressPlaceholder")}
          value={address}
          disabled={opening}
          spellCheck={false}
          onFocus={(event) => {
            setEditing(true);
            event.currentTarget.select();
          }}
          onBlur={() => setEditing(false)}
          onChange={(event) => setAddress(event.target.value)}
          onKeyDown={(event) => event.key === "Escape" && !isComposing(event) && event.currentTarget.blur()}
        />
        <DropdownMenu
          placement="bottom-end"
          items={[
            { label: t("browser.openOutside"), icon: <ExternalLink size="md" />, disabled: !url, onSelect: () => url && void window.open(url, "_blank", "noreferrer") },
            { label: t("browser.copyAddress"), icon: <Copy size="md" />, disabled: !url, onSelect: () => url && void copyText(url).then((copied) => copied && toast({ title: t("browser.copied") })) },
            "separator",
            {
              label: t("browser.clear"),
              icon: <Trash2 size="md" />,
              onSelect: () =>
                void confirm({ title: t("browser.clearTitle"), description: t("browser.clearHint"), confirmLabel: t("browser.clearConfirm"), danger: true }).then(
                  (yes) => yes && void client.run("browser_clear", {}, { yes: true }).then(() => toast({ title: t("browser.cleared") })),
                ),
            },
          ]}
          trigger={(props) => (
            <IconButton {...props} size="sm" label={t("browser.more")}>
              <MoreHorizontal size="md" />
            </IconButton>
          )}
        />
      </form>
      <div
        ref={view}
        className={`browser-view${dragOver ? " is-drag-over" : ""}`}
        onPointerDown={state.open && hasFrame ? onPointerDown : undefined}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onContextMenu={(event) => event.preventDefault()}
      >
        {chooser ? (
          <div
            className={`browser-chooser${dragOver ? " is-drag-over" : ""}`}
            role="region"
            aria-label={chooserPrompt}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
          >
            <span className="browser-chooser-icon" aria-hidden="true">
              {chooser.directory ? <FolderOpen size="sm" /> : <Upload size="sm" />}
            </span>
            <span className="browser-chooser-text" title={chooser.accept ? `${chooserPrompt} (${chooser.accept})` : chooserPrompt}>
              {chooserPrompt}
            </span>
            <input
              ref={fileInput}
              type="file"
              className="browser-file-input"
              multiple={Boolean(chooser.multiple && !chooser.directory)}
              accept={chooser.directory ? undefined : chooserAccept}
              onChange={onFilePicked}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={uploading}
              onClick={() => {
                if (!fileInput.current || !chooser) return;
                pickedFor.current = { id: chooser.id, pageId: chooser.pageId, multiple: chooser.multiple, directory: chooser.directory };
                fileInput.current.value = "";
                fileInput.current.click();
              }}
            >
              {chooserButton}
            </Button>
            <IconButton size="sm" label={t("browser.cancelUpload")} disabled={uploading} onClick={cancelChooser}>
              <X size="sm" />
            </IconButton>
          </div>
        ) : null}
        {state.open && size ? (
          <>
            <img
              ref={frame}
              className="browser-frame"
              alt={state.title ?? ""}
              draggable={false}
            />
            <textarea ref={typing} className="browser-typing" aria-label={t("browser.typeInPage")} onKeyDown={onKeyDown} onInput={(event) => !(event.nativeEvent as InputEvent).isComposing && onTyped()} onCompositionEnd={onTyped} />
          </>
        ) : !state.open ? (
          <Empty fill art={<GameIcon name="internet" tone="neutral" size={40} />} title={t("browser.emptyTitle")} description={t("browser.emptyHint")} />
        ) : null}
      </div>
      {confirmDialog}
    </section>
  );
}
