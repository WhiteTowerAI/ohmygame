// The Assets panel's sources, as OhMyGame's (asset-source-browser.tsx): a tab for each site an installed plugin
// searches (`omg assets sources`), its collections, a search, the results as tiles and, for the one picked, its author,
// license and page with Add, which downloads it into the project (`omg assets add`) and credits it in CREDITS.md where
// its license asks. The person's click on Add is the yes an agent's add waits for.
import { useCallback, useEffect, useRef, useState } from "react";
import { engine, onNewEvents, projectClient } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Check, ExternalLink, Plus, Spinner } from "../icons.ts";
import { Alert, Button, Empty, MediaTile, SearchInput, Sheet, Skeleton, Tabs } from "../ui/index.ts";

type Words = string | Record<string, string>;
type Media = "image" | "video" | "audio" | "3d";

export interface AssetSource {
  id: string;
  plugin: string;
  pluginName: string;
  title: Words;
  description?: Words;
  media: Media[];
  collections?: { id: string; title: Words }[];
}

interface Item {
  id: string;
  name: string;
  media: Media;
  thumbnail?: string;
  preview?: string;
  width?: number;
  height?: number;
  author?: string;
  license?: string;
  url?: string;
}

/** A name in the page's language, else in English. */
export const wordsIn = (value: Words) => (typeof value === "string" ? value : (value[language()] ?? value.en ?? ""));
const category = (media: Media) => (media === "3d" ? "model" : media);
/** Small pictures (pixel art) stay sharp when shown large. */
const pixelArt = (item: Item) => item.media === "image" && !!item.width && !!item.height && item.width <= 64 && item.height <= 64;
const message = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

/** The installed plugins' sources, again when plugins change; none when they can't be read. */
export function useAssetSources(): AssetSource[] {
  const [sources, setSources] = useState<AssetSource[]>([]);
  const load = useCallback(() => {
    engine.run("asset_sources", {}).then(
      (result) => setSources((result.data as { sources: AssetSource[] }).sources),
      () => setSources([]),
    );
  }, []);
  useEffect(() => {
    load();
    return onNewEvents((event) => (event.type === "catalog.changed" || event.type === "plugin.changed") && load());
  }, [load]);
  return sources;
}

/** The project's own assets, then a tab for each source. */
export function SourceTabs({ sources, value, onChange }: { sources: AssetSource[]; value: string; onChange: (value: string) => void }) {
  return <Tabs label={t("assetSources.tabs")} value={value} onChange={onChange} tabs={[{ value: "", label: t("assetSources.thisProject") }, ...sources.map((source) => ({ value: source.id, label: wordsIn(source.title) }))]} />;
}

export function SourceBrowser({ root, source, onShow }: { root: string; source: AssetSource; onShow: () => void }) {
  const [query, setQuery] = useState("");
  const [words, setWords] = useState("");
  const [collection, setCollection] = useState(source.collections?.[0]?.id);
  const [items, setItems] = useState<Item[]>([]);
  const [next, setNext] = useState<string>();
  const [phase, setPhase] = useState<"loading" | "error" | "ready">("loading");
  const [error, setError] = useState<string>();
  const [more, setMore] = useState(false);
  const [selected, setSelected] = useState<Item>();
  const [adding, setAdding] = useState<string>();
  const [addError, setAddError] = useState<string>();
  /** What was added from here while the panel is open, by id. */
  const [added, setAdded] = useState<Set<string>>(new Set());
  const asked = useRef(0);

  // Typing settles before a search goes to the site.
  useEffect(() => {
    const timer = setTimeout(() => setWords(query.trim()), 400);
    return () => clearTimeout(timer);
  }, [query]);

  const search = useCallback(
    (cursor?: string) =>
      engine.run("asset_search", { source: source.id, query: words, thumbnails: true, ...(collection ? { collection } : {}), ...(cursor ? { cursor } : {}) }).then((result) => result.data as { items: Item[]; next?: string }),
    [source.id, words, collection],
  );
  const load = useCallback(() => {
    const turn = ++asked.current;
    setPhase("loading");
    setError(undefined);
    search().then(
      (answer) => {
        if (turn !== asked.current) return;
        setItems(answer.items);
        setNext(answer.next);
        setPhase("ready");
      },
      (cause: unknown) => {
        if (turn !== asked.current) return;
        setError(message(cause));
        setPhase("error");
      },
    );
  }, [search]);
  useEffect(load, [load]);

  const loadMore = async () => {
    if (!next || more) return;
    const turn = asked.current;
    setMore(true);
    try {
      const answer = await search(next);
      if (turn !== asked.current) return;
      setItems((current) => [...current, ...answer.items.filter((item) => !current.some((known) => known.id === item.id))]);
      setNext(answer.next);
    } catch (cause) {
      if (turn === asked.current) setError(message(cause));
    } finally {
      setMore(false);
    }
  };

  const add = async (item: Item) => {
    setAdding(item.id);
    setAddError(undefined);
    try {
      await projectClient(root).run("asset_add", { source: source.id, id: item.id }, { yes: true });
      setAdded((current) => new Set(current).add(item.id));
    } catch (cause) {
      setAddError(message(cause));
    } finally {
      setAdding(undefined);
    }
  };

  const preview = (item: Item) => (item.thumbnail ? <img className={`library-source-thumb${pixelArt(item) ? " library-pixel-art" : ""}`} src={item.thumbnail} alt="" draggable={false} referrerPolicy="no-referrer" /> : undefined);
  const description = source.description ? wordsIn(source.description) : undefined;
  return (
    <>
      <div className="library-filter-row">
        {source.collections && collection ? (
          <Tabs<string> variant="pills" label={t("assetSources.sourceCollections", { title: wordsIn(source.title) })} value={collection} onChange={setCollection} tabs={source.collections.map((each) => ({ value: each.id, label: wordsIn(each.title) }))} />
        ) : null}
        <span className="library-filter-spacer" />
        <div className="assets-search">
          <SearchInput value={query} onChange={setQuery} label={t("assetSources.search", { title: wordsIn(source.title) })} placeholder={t("assetSources.search", { title: wordsIn(source.title) })} />
        </div>
      </div>
      <p className="library-source-description">{description ? `${description} · ` : ""}{t("assetSources.sourceBy", { plugin: source.pluginName })}</p>
      {phase === "loading" ? (
        <div className="library-tiles" aria-busy="true" aria-label={t("assetSources.loading")}>
          {Array.from({ length: 8 }, (_, index) => (
            <span className="library-skeleton" key={index}>
              <Skeleton height="auto" radius={12} />
              <Skeleton width="60%" />
            </span>
          ))}
        </div>
      ) : phase === "error" ? (
        <Empty title={t("assetSources.sourceFailed", { title: wordsIn(source.title) })} description={error} action={<Button size="sm" onClick={load}>{t("assetSources.retry")}</Button>} />
      ) : !items.length ? (
        <Empty title={t("assetSources.sourceEmpty")} />
      ) : (
        <>
          <div className="library-tiles">
            {items.map((item) => (
              <MediaTile
                key={item.id}
                category={category(item.media)}
                name={item.name}
                meta={item.license}
                selected={selected?.id === item.id}
                preview={preview(item)}
                badge={added.has(item.id) ? <Check size="xs" aria-label={t("assetSources.added")} /> : undefined}
                onClick={() => (setAddError(undefined), setSelected(item))}
              />
            ))}
          </div>
          {error ? <Alert tone="danger" title={error} /> : null}
          {next ? (
            <div className="library-source-more">
              <Button size="sm" variant="ghost" disabled={more} icon={more ? <Spinner size="sm" /> : undefined} onClick={() => void loadMore()}>
                {t("assetSources.more")}
              </Button>
            </div>
          ) : null}
        </>
      )}
      <Sheet
        open={!!selected}
        onClose={() => setSelected(undefined)}
        title={selected?.name ?? ""}
        footer={
          selected ? (
            <>
              {selected.url ? (
                <Button variant="ghost" icon={<ExternalLink size="sm" />} onClick={() => window.open(selected.url, "_blank", "noopener,noreferrer")}>
                  {t("assetSources.openSourcePage")}
                </Button>
              ) : null}
              <span className="library-filter-spacer" />
              {added.has(selected.id) ? (
                <Button variant="primary" onClick={() => (setSelected(undefined), onShow())}>
                  {t("assetSources.show")}
                </Button>
              ) : (
                <Button variant="primary" disabled={adding !== undefined} icon={adding === selected.id ? <Spinner size="sm" /> : <Plus size="sm" />} onClick={() => void add(selected)}>
                  {adding === selected.id ? t("assetSources.adding") : t("assetSources.add")}
                </Button>
              )}
            </>
          ) : undefined
        }
      >
        {selected ? (
          <>
            <div className={`library-sheet-preview is-${category(selected.media)}${pixelArt(selected) ? " is-pixel-art" : ""}`}>{selected.thumbnail ? <img src={selected.thumbnail} alt="" draggable={false} referrerPolicy="no-referrer" /> : null}</div>
            {selected.media === "audio" && selected.preview ? <audio className="library-source-listen" controls src={selected.preview} aria-label={selected.name} /> : null}
            <dl className="library-sheet-props">
              {selected.width && selected.height ? (
                <>
                  <dt>{t("assetSources.dimensions")}</dt>
                  <dd>
                    {selected.width} × {selected.height}
                  </dd>
                </>
              ) : null}
              <dt>{t("assetSources.source")}</dt>
              <dd>{wordsIn(source.title)}</dd>
              {selected.author ? (
                <>
                  <dt>{t("assetSources.author")}</dt>
                  <dd>{selected.author}</dd>
                </>
              ) : null}
              {selected.license ? (
                <>
                  <dt>{t("assetSources.license")}</dt>
                  <dd>{selected.license}</dd>
                </>
              ) : null}
            </dl>
            {addError ? (
              <p className="library-page-dialog-error" role="alert">
                {addError}
              </p>
            ) : null}
          </>
        ) : null}
      </Sheet>
    </>
  );
}
