// A .glb or .gltf to turn and play, as OhMyGame's model preview: drag to turn, the wheel to zoom, and under it Play
// and the clip when the model has animations. three.js loads only when a model is on screen (model-scene.ts).
import { useEffect, useRef, useState } from "react";
import { fileUrl } from "../engine.ts";
import { t } from "../i18n.ts";
import { Box, Pause, Play, TriangleAlert } from "../icons.ts";
import { Button, Dialog, Select, Spinner } from "../ui/index.ts";
import type { ModelScene } from "./model-scene.ts";

/** Whether the viewer can show this file. */
export const viewable = (path: string) => /\.(glb|gltf)$/i.test(path);

/**
 * `url` is the file's address (`fileUrl`); a .gltf's own files are fetched next to it. `interactive` off leaves the
 * pointer to the page (a canvas node not selected); `controls` off hides Play; `autoPlay` starts the first clip.
 */
export function ModelView({ url, label, interactive = true, controls = true, autoPlay = false }: { url: string; label: string; interactive?: boolean; controls?: boolean; autoPlay?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const shown = useRef<ModelScene>(undefined);
  const [state, setState] = useState<"waiting" | "loading" | "ready" | "failed">("waiting");
  const [clips, setClips] = useState<string[]>([]);
  const [clip, setClip] = useState<string>();
  const [playing, setPlaying] = useState(autoPlay);

  // Loads once it's on screen; a canvas of models doesn't start them all at once.
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let done = false;
    let scene: ModelScene | undefined;
    setState("waiting");
    setClips([]);
    setClip(undefined);
    const load = async () => {
      setState("loading");
      try {
        const [{ showModel }, bytes] = await Promise.all([
          import("./model-scene.ts"),
          fetch(url).then((response) => {
            if (!response.ok) throw new Error(`${response.status}`);
            return response.arrayBuffer();
          }),
        ]);
        if (done) return;
        const query = new URL(url, location.href).searchParams;
        const root = query.get("root") ?? "";
        const path = query.get("path") ?? "";
        const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        scene = await showModel(element, bytes, folder, (relative) => fileUrl(root, relative), interactive);
        if (done) return scene.dispose();
        shown.current = scene;
        setClips(scene.clips);
        setState("ready");
      } catch (cause) {
        console.error("3D preview failed", cause);
        if (!done) setState("failed");
      }
    };
    const watcher = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        watcher.disconnect();
        void load();
      }
    });
    watcher.observe(element);
    return () => {
      done = true;
      watcher.disconnect();
      scene?.dispose();
      shown.current = undefined;
    };
    // `interactive` is set below without loading again.
  }, [url]);

  useEffect(() => shown.current?.setInteractive(interactive), [interactive, state]);
  useEffect(() => shown.current?.play(controls && playing ? (clip ?? clips[0]) : undefined), [controls, playing, clip, clips, state]);

  return (
    <div className={`model-view${interactive ? " nodrag nowheel" : ""}`} role="img" aria-label={label}>
      <div className="model-view-stage">
        <canvas ref={canvas} />
        {state !== "ready" && (
          <span className={`model-view-state${state === "failed" ? " is-failed" : ""}`} role={state === "failed" ? "alert" : undefined}>
            {state === "failed" ? <TriangleAlert size="md" aria-hidden="true" /> : state === "loading" ? <Spinner size={20} /> : <Box size="lg" aria-hidden="true" />}
            {state === "failed" ? t("modelView.failed") : null}
          </span>
        )}
      </div>
      {controls && state === "ready" && clips.length > 0 && (
        // A model with nothing to play is a still: it gets no controls.
        <div className="model-view-controls nodrag">
          <Button size="sm" icon={playing ? <Pause size="sm" /> : <Play size="sm" />} aria-pressed={playing} onClick={() => setPlaying((value) => !value)}>
            {playing ? t("modelView.pause") : t("modelView.play")}
          </Button>
          {clips.length > 1 && <Select size="sm" label={t("modelView.clip")} value={clip ?? clips[0]} options={clips.map((name) => ({ value: name, label: name.replace(/_/g, " ") }))} onChange={setClip} />}
        </div>
      )}
    </div>
  );
}

/** A model opened from the assets or the files: as big as the window allows, its first clip playing. */
export function ModelDialog({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} size="lg" title={name} className="model-dialog">
      <ModelView url={url} label={name} autoPlay />
    </Dialog>
  );
}
