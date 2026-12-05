// The game's tuning panel, as OhMyGame's (game-tuning-panel.tsx): beside the game, a slider or switch for each value
// in its tuning file, moving the running game at once (`omg tune id=value`); Save writes them to the file, and the
// save can be undone. Without a file, or with a broken one, the agent is asked to set it up or fix it.
import type { EngineClient } from "@omg/client";
import type { PreviewTuningEvent, TuningItem, TuningScalar, TuningState } from "@omg/protocol";
import { useEffect, useRef, useState } from "react";
import { onEvents } from "../engine.ts";
import { t } from "../i18n.ts";
import { RotateCcw, SlidersHorizontal, X } from "../icons.ts";
import { Alert, Button, Empty, IconButton, Slider, Switch } from "../ui/index.ts";

// Sent to the agent, so in English.
const CONTRACT = "`omg tune` describes the tuning file and how the game listens for new values; follow it, and check the result with `omg tune`.";
const SET_UP_PROMPT = `Make this game tunable from the Tune panel: move the 5 to 10 constants that most shape how it plays into its tuning file. ${CONTRACT}`;
const ADD_MORE_PROMPT = `Add more of this game's constants to its tuning file, choosing the ones that most shape how it plays and keeping the current values. ${CONTRACT}`;
const CONNECT_PROMPT = `This game has a tuning file, but the running game isn't listening for new values. Connect it. ${CONTRACT} If the page has a Content-Security-Policy that blocks the preview's script, say so.`;
const fixPrompt = (file: string, error: string) => `${file} can't be used as this game's tuning file: ${error} Fix it. ${CONTRACT}`;

/** Where a game keeps its tuning (the engine's preview/tuning.ts). */
export const TUNING_FILES = ["public/tuning.json", "tuning.json"];

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const valueOf = (state: TuningState, item: TuningItem): TuningScalar => (Object.hasOwn(state.draft, item.id) ? state.draft[item.id]! : item.value);

/** Sits beside the game rather than over it, so the game stays in sight while values change. */
export function TuningPanel({ client, root, running, onAskAgent, onClose }: { client: EngineClient; root: string; running: boolean; onAskAgent: (text: string) => void; onClose: () => void }) {
  const [state, setState] = useState<TuningState>();
  // What was moved and not yet confirmed, so an older answer can't move the slider back.
  const [moved, setMoved] = useState<Record<string, TuningScalar>>({});
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string>();
  const [undone, setUndone] = useState(false);
  const unsent = useRef(new Map<string, TuningScalar | null>());
  const sending = useRef<Promise<boolean> | undefined>(undefined);
  // Answers and announcements can cross: the newest state wins, whichever arrives last.
  const newest = useRef(0);
  const receive = (next: TuningState) => {
    if (next.sequence < newest.current) return;
    newest.current = next.sequence;
    setState(next);
  };
  const tune = async (input: Record<string, unknown>) => {
    const result = await client.run("tune", input);
    receive(result.data as TuningState);
    return result.data as TuningState & { saved?: number };
  };

  useEffect(() => {
    let current = true;
    void client.run("tune", {}).then(
      (result) => current && receive(result.data as TuningState),
      (cause: unknown) => current && setError(message(cause)),
    );
    const stop = onEvents((event) => {
      const data = event.data as PreviewTuningEvent;
      if (event.type === "preview.tuning" && data.project === root) receive(data.state);
    });
    return () => {
      current = false;
      stop();
    };
  }, [client, root]);

  // Only the latest value of a dragged slider matters, one request at a time.
  function flush(): Promise<boolean> {
    if (!sending.current && !unsent.current.size) return Promise.resolve(true);
    sending.current ??= (async () => {
      try {
        while (unsent.current.size) {
          const set = [...unsent.current].map(([id, value]) => `${id}=${value === null ? "saved" : String(value)}`);
          unsent.current.clear();
          await tune({ set });
        }
        setMoved({});
        setError(undefined);
        return true;
      } catch (cause) {
        unsent.current.clear();
        setMoved({});
        setError(message(cause));
        return false;
      } finally {
        sending.current = undefined;
      }
    })();
    return sending.current;
  }

  function change(id: string, value: TuningScalar | null) {
    setSaved(undefined);
    setUndone(false);
    unsent.current.set(id, value);
    setMoved((current) => {
      const { [id]: _previous, ...rest } = current;
      return value === null ? rest : { ...rest, [id]: value };
    });
    void flush();
  }

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  // What the panel shows is what gets saved, so the last moves go first.
  const save = () =>
    act(async () => {
      if (!(await flush())) return;
      const next = await tune({ save: true });
      setUndone(false);
      setSaved(next.file ?? "");
    });
  const undo = () =>
    act(async () => {
      await tune({ undo: true });
      setSaved(undefined);
      setUndone(true);
    });
  const revert = () =>
    act(async () => {
      if (!(await flush())) return;
      await tune({ revert: true });
    });

  // A game reloading stops listening for a moment: only a game that stays away is reported.
  const listening = !!state?.connected;
  const [away, setAway] = useState(false);
  useEffect(() => {
    setAway(false);
    if (listening || !running) return;
    const timer = setTimeout(() => setAway(true), 2000);
    return () => clearTimeout(timer);
  }, [listening, running]);

  const items = state && !state.error ? state.values : [];
  const value = (item: TuningItem) => (Object.hasOwn(moved, item.id) ? moved[item.id]! : valueOf(state!, item));
  const changes = items.filter((item) => value(item) !== item.value).length;

  return (
    <aside className="game-tuning-panel" aria-label={t("gameTuning.title")}>
      <header className="game-tuning-header">
        <strong>{t("gameTuning.title")}</strong>
        <IconButton size="sm" label={t("gameTuning.close")} onClick={onClose}>
          <X size="sm" />
        </IconButton>
      </header>
      {error ? <Alert tone="danger" title={error} /> : null}
      {state?.error ? (
        <Alert
          tone="danger"
          title={t("gameTuning.invalidTitle", { file: state.file ?? "tuning.json" })}
          action={
            <Button size="sm" onClick={() => onAskAgent(fixPrompt(state.file ?? "tuning.json", state.error!))}>
              {t("gameTuning.fix")}
            </Button>
          }
        >
          {state.error}
        </Alert>
      ) : null}
      {state && !state.error && !items.length ? (
        <Empty
          fill
          icon={<SlidersHorizontal size="md" />}
          title={t("gameTuning.emptyTitle")}
          description={t("gameTuning.empty")}
          action={
            <Button variant="primary" onClick={() => onAskAgent(SET_UP_PROMPT)}>
              {t("gameTuning.setUp")}
            </Button>
          }
        />
      ) : null}
      {items.length ? (
        <>
          <p className="game-tuning-intro">{t("gameTuning.intro")}</p>
          {!running ? (
            <p className="game-tuning-status">{t("gameTuning.notRunning")}</p>
          ) : listening ? (
            <p className="game-tuning-status is-connected" role="status">
              {t("gameTuning.connected")}
            </p>
          ) : !away ? null : (
            <Alert
              title={t("gameTuning.notConnectedTitle")}
              action={
                <Button size="sm" onClick={() => onAskAgent(CONNECT_PROMPT)}>
                  {t("gameTuning.connect")}
                </Button>
              }
            >
              {t("gameTuning.notConnected")}
            </Alert>
          )}
          <div className="game-tuning-values">
            {items.map((item) => {
              const current = value(item);
              return (
                <div className={`game-tuning-value${current !== item.value ? " is-changed" : ""}`} key={item.id}>
                  <div className="game-tuning-label">
                    <span>{item.label}</span>
                    {current !== item.value ? (
                      <IconButton size="sm" label={t("gameTuning.resetValue", { label: item.label })} onClick={() => change(item.id, null)}>
                        <RotateCcw size="xs" />
                      </IconButton>
                    ) : null}
                  </div>
                  {"min" in item ? (
                    <Slider label={item.label} min={item.min} max={item.max} step={item.step ?? (item.max - item.min) / 100} value={current as number} onChange={(next) => change(item.id, next)} format={(number) => String(Number(number.toFixed(4)))} />
                  ) : (
                    <Switch size="sm" label={item.label} checked={current as boolean} onChange={(next) => change(item.id, next)} />
                  )}
                </div>
              );
            })}
          </div>
          <footer className="game-tuning-footer">
            {saved !== undefined ? (
              <p className="game-tuning-status" role="status">
                {t("gameTuning.saved", { file: saved })}
                {state!.canUndo ? (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void undo()}>
                    {t("gameTuning.undo")}
                  </Button>
                ) : null}
              </p>
            ) : undone ? (
              <p className="game-tuning-status" role="status">
                {t("gameTuning.undone")}
              </p>
            ) : changes ? (
              <p className="game-tuning-status" role="status">
                {t("gameTuning.changed", { count: changes })}
              </p>
            ) : null}
            <div className="game-tuning-actions">
              <Button size="sm" variant="primary" disabled={busy || !changes} onClick={() => void save()}>
                {t("gameTuning.save")}
              </Button>
              <Button size="sm" disabled={busy || !changes} onClick={() => void revert()}>
                {t("gameTuning.revert")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onAskAgent(ADD_MORE_PROMPT)}>
                {t("gameTuning.addMore")}
              </Button>
            </div>
          </footer>
        </>
      ) : null}
    </aside>
  );
}
