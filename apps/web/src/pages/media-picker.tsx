// The media picker, as OhMyGame's (media-picker.tsx): one dialog for a project's pictures, sounds, videos and models,
// narrowed by kind and a search, with the other projects a choice away (what is picked there is copied in) and Upload
// for a file from this computer. The publish cover, the project icon, the canvas's "From assets" and the chat's
// pictures all pick through it.
import { memo, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fileUrl, fileVersion, projectClient, projectDisplayName, upload } from "../engine.ts";
import { t } from "../i18n.ts";
import { Check, Search, Upload } from "../icons.ts";
import { GameIcon } from "../game-icon.tsx";
import { useListPage } from "../list-window.tsx";
import { useMediaThumbnail } from "../media-thumbnails.ts";
import { useProjects } from "../shell.tsx";
import { Button, CategoryMark, Dialog, Empty, Loading, MediaTile, SearchInput, Select, Tabs } from "../ui/index.ts";
import { LARGE_MODEL_BYTES, ModelStill, viewable } from "./model-view.tsx";

type Kind = "image" | "audio" | "video" | "model";
const KINDS: readonly Kind[] = ["image", "audio", "video", "model"];

/** A file picked: its project and where it is in it. */
export interface Picked {
  root: string;
  path: string;
  kind: Kind;
}

interface Asset {
  path: string;
  kind: Kind;
  size: number;
  modifiedAt: string;
}

/** Where a picked file or an upload lands in a project that didn't have it. */
const IMPORTED = ".ohmygame/media/imported";

/** The path in `root` of what was picked: as it is when it is there, else a copy brought in. */
export async function intoProject(root: string, item: Picked | File | { path: string; name: string }): Promise<string> {
  if (!(item instanceof File) && "root" in item && item.root === root) return item.path;
  const name = item instanceof File ? item.name : "name" in item ? item.name : item.path.slice(item.path.lastIndexOf("/") + 1);
  const from = item instanceof File ? await upload(item, item.name) : "root" in item ? `${item.root}/${item.path}` : item.path;
  const result = await projectClient(root).run("file_new", { path: `${IMPORTED}/${name}`, from, free: true });
  return (result.data as { path: string }).path;
}

/** One picker tile with bounded image/video WebP thumbnails and cached 3D stills. */
const PickerTile = memo(function PickerTile({
  root,
  asset,
  selected,
  multiple,
  scrollRoot,
  onChoose,
}: {
  root: string;
  asset: Asset;
  selected: boolean;
  multiple: boolean;
  scrollRoot: RefObject<Element | null>;
  onChoose: (asset: Asset) => void;
}) {
  const tileRef = useRef<HTMLButtonElement>(null);
  const version = fileVersion(asset);
  const url = fileUrl(root, asset.path, version);
  const thumbKind = asset.kind === "video" ? "video" : "image";
  const wantsThumb = asset.kind === "image" || asset.kind === "video";
  const thumb = useMediaThumbnail(tileRef, wantsThumb ? url : undefined, thumbKind, {
    bytes: asset.kind === "image" ? asset.size : undefined,
    root: scrollRoot,
    rootMargin: "160px",
    trackExit: true,
  });
  return (
    <MediaTile
      ref={tileRef}
      src={wantsThumb ? thumb.src : undefined}
      preview={
        asset.kind === "model" && viewable(asset.path) && asset.size <= LARGE_MODEL_BYTES ? (
          <ModelStill url={url} version={version ?? asset.modifiedAt} scrollRoot={scrollRoot} />
        ) : undefined
      }
      category={asset.kind}
      name={asset.path.slice(asset.path.lastIndexOf("/") + 1)}
      title={asset.path}
      meta={asset.path.includes("/") ? asset.path.slice(0, asset.path.lastIndexOf("/")) : undefined}
      ratio="1 / 1"
      selected={selected}
      badge={multiple && selected ? <Check size="xs" /> : undefined}
      onClick={() => onChoose(asset)}
    />
  );
});

export function MediaPicker({
  title,
  root,
  kinds = KINDS,
  accept,
  multiple,
  upload: uploadAccept,
  onPick,
  onClose,
}: {
  title: string;
  /** The project it opens on. */
  root: string;
  /** What it offers; all media when left out. */
  kinds?: readonly Kind[];
  /** A narrower test on the file's path, such as the picture formats a cover takes. */
  accept?: (path: string) => boolean;
  /** Picks up to `max`; the footer's button hands them over. */
  multiple?: { max: number; action: (count: number) => string };
  /** Offers Upload for files of these types (an <input> accept). */
  upload?: string;
  /** What was picked, from this project, another or this computer. */
  onPick: (items: (Picked | File)[]) => void;
  onClose: () => void;
}) {
  const projects = useProjects();
  const [shown, setShown] = useState(root);
  const [listing, setListing] = useState<{ root: string; assets?: Asset[]; error?: string }>();
  const [kind, setKind] = useState<"all" | Kind>("all");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Picked[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    setListing({ root: shown });
    projectClient(shown)
      .run("project_assets", {})
      .then(
        (result) => active && setListing({ root: shown, assets: (result.data as { assets: Asset[] }).assets }),
        (cause: unknown) => active && setListing({ root: shown, error: cause instanceof Error ? cause.message : String(cause) }),
      );
    return () => {
      active = false;
    };
  }, [shown]);

  const offered = useMemo(() => (listing?.assets ?? []).filter((asset) => kinds.includes(asset.kind) && (accept?.(asset.path) ?? true)), [listing, kinds, accept]);
  const present = useMemo(() => KINDS.filter((each) => offered.some((asset) => asset.kind === each)), [offered]);
  const shownKind = present.includes(kind as Kind) ? kind : "all";
  const words = query.trim().toLowerCase();
  const visible = useMemo(
    () => offered.filter((asset) => (shownKind === "all" || asset.kind === shownKind) && (!words || asset.path.toLowerCase().includes(words))),
    [offered, shownKind, words],
  );
  const pickedPaths = useMemo(() => new Set(picked.filter((item) => item.root === shown).map((item) => item.path)), [picked, shown]);
  const page = useListPage(visible.length, { batch: 36, root: gridRef, resetKey: `${shown}\0${shownKind}\0${words}` });
  const multipleMax = multiple?.max;
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const choose = useCallback(
    (asset: Asset) => {
      const item = { root: shown, path: asset.path, kind: asset.kind };
      if (multipleMax === undefined) {
        onPickRef.current([item]);
        return;
      }
      setPicked((current) =>
        current.some((each) => each.root === shown && each.path === asset.path)
          ? current.filter((each) => !(each.root === shown && each.path === asset.path))
          : current.length >= multipleMax
            ? current
            : [...current, item],
      );
    },
    [shown, multipleMax],
  );
  const others = (projects ?? []).filter((project) => !project.missing);

  return (
    <Dialog
      open
      size="lg"
      title={title}
      onClose={onClose}
      footer={
        uploadAccept || multiple ? (
          <>
            {uploadAccept ? (
              <Button variant="ghost" icon={<Upload size="sm" />} onClick={() => input.current?.click()}>
                {t("mediaPicker.upload")}
              </Button>
            ) : null}
            <span className="library-filter-spacer" />
            {multiple ? (
              <>
                <span className="media-picker-count">{t("mediaPicker.picked", { count: picked.length, max: multiple.max })}</span>
                <Button variant="primary" disabled={!picked.length} onClick={() => onPick(picked)}>
                  {picked.length ? multiple.action(picked.length) : t("mediaPicker.addNone")}
                </Button>
              </>
            ) : null}
          </>
        ) : undefined
      }
    >
      <div className="media-picker">
        <div className="media-picker-toolbar">
          {present.length > 1 ? (
            <Tabs
              variant="pills"
              label={t("assets.kinds")}
              value={shownKind}
              onChange={setKind}
              tabs={[{ value: "all" as const, label: t("assets.kind.all") }, ...present.map((each) => ({ value: each, label: t(`assets.kind.${each}`), icon: <CategoryMark category={each} /> }))]}
            />
          ) : null}
          {present.length > 1 ? <span className="library-filter-spacer" /> : null}
          {others.length > 1 ? (
            <Select size="sm" label={t("mediaPicker.project")} value={shown} onChange={setShown} options={others.map((project) => ({ value: project.root, label: project.root === root ? t("mediaPicker.thisProject", { name: projectDisplayName(project) }) : projectDisplayName(project) }))} />
          ) : null}
          <div className="assets-search">
            <SearchInput value={query} onChange={setQuery} label={t("assets.search")} placeholder={t("assets.search")} />
          </div>
        </div>
        {listing?.error ? (
          <Empty tone="error" title={listing.error} />
        ) : !listing?.assets ? (
          <Loading />
        ) : !visible.length ? (
          offered.length ? <Empty icon={<Search size="md" />} title={t("assets.noMatch")} /> : <Empty art={<GameIcon name="palette" tone="neutral" size={40} />} title={t("mediaPicker.empty")} />
        ) : (
          <div ref={gridRef} className="media-picker-grid">
            {visible.slice(0, page.limit).map((asset) => (
              <PickerTile
                key={asset.path}
                root={shown}
                asset={asset}
                selected={pickedPaths.has(asset.path)}
                multiple={Boolean(multiple)}
                scrollRoot={gridRef}
                onChoose={choose}
              />
            ))}
            {page.more}
          </div>
        )}
        {uploadAccept ? (
          <input
            ref={input}
            className="visually-hidden"
            type="file"
            accept={uploadAccept}
            multiple={!!multiple}
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              const files = [...(event.target.files ?? [])].slice(0, multiple?.max ?? 1);
              event.target.value = "";
              if (files.length) onPick(files);
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
