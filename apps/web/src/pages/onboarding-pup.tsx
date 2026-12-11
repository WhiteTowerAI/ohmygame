// Quiet pixel Shiba pup perched on the Onboarding card and Settings › About card rim: rests calmly, wags when the
// pointer approaches, naps when idle, and hops + barks when petted. Respects prefers-reduced-motion.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n.ts";

const DOG = {
  sit: [
    "..........e..e..",
    "..........ee.ee.",
    ".........bbbbbb.",
    ".........bbbkbbb",
    ".........bbbbbbn",
    "........wwwwbbb.",
    ".......bbwwww...",
    "t.....bbbbbww...",
    "tt...bbbbbbww...",
    ".tbbbbbbbbbwb...",
    "..wwwbbbb.ww.w..",
  ],
  sitWag: [
    "..........e..e..",
    "..........ee.ee.",
    ".........bbbbbb.",
    ".........bbbkbbb",
    ".........bbbbbbn",
    "t.......wwwwbbb.",
    "t......bbwwww...",
    ".t....bbbbbww...",
    "..b..bbbbbbww...",
    "..bbbbbbbbbwb...",
    "..wwwbbbb.ww.w..",
  ],
  stand: [
    "..........e..e..",
    "..........ee.ee.",
    ".........bbbbbb.",
    ".........bbbkbbb",
    "t........bbbbbbn",
    "tt.......wwwbbb.",
    ".tbbbbbbbbwww...",
    "..bbbbbbbbbbb...",
    "..bbbbbbbbbbb...",
    "..wb.wb..wb.wb..",
    "..ww.ww..ww.ww..",
  ],
  standWag: [
    "..........e..e..",
    "..........ee.ee.",
    "t........bbbbbb.",
    "t........bbbkbbb",
    ".t.......bbbbbbn",
    "..b......wwwbbb.",
    "..bbbbbbbbwww...",
    "..bbbbbbbbbbb...",
    "..bbbbbbbbbbb...",
    "..wb.wb..wb.wb..",
    "..ww.ww..ww.ww..",
  ],
  sleep: [
    "................",
    "................",
    "................",
    "................",
    "................",
    ".........ee.ee..",
    "t.......bbbbbb..",
    "tbbbbbbbbbccbbbn",
    ".bbbbbbbbbbbbbb.",
    ".wwbbbbbbbbwwww.",
    "................",
  ],
} as const;

type Pose = keyof typeof DOG;
type Mood = "sit" | "alert" | "sleep";

const SHIBA_COLORS: Readonly<Record<string, string>> = {
  b: "#e9a867",
  t: "#e9a867",
  w: "#fff4e6",
  e: "#c9783c",
  k: "#2b2420",
  n: "#2b2420",
  c: "#c9783c",
};

const NEAR_DISTANCE = 150;
const SLEEP_AFTER_MS = 18_000;

export function OnboardingPup({ className, excited = false, starHref }: { className?: string; excited?: boolean; starHref?: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [mood, setMood] = useState<Mood>("sit");
  const [flip, setFlip] = useState(false);
  const [blink, setBlink] = useState(false);
  const [wag, setWag] = useState(false);
  const [hopId, setHopId] = useState<number>();
  const [barkId, setBarkId] = useState<number>();

  const moodRef = useRef<Mood>("sit");
  moodRef.current = mood;
  const sleepTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const barkTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const petSeq = useRef(0);

  const scheduleSleep = useCallback(() => {
    clearTimeout(sleepTimer.current);
    sleepTimer.current = setTimeout(() => setMood("sleep"), SLEEP_AFTER_MS);
  }, []);

  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    scheduleSleep();
    let frame = 0;
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const { clientX: x, clientY: y } = event;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const rect = rootRef.current?.getBoundingClientRect();
        if (!rect) return;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const near = Math.hypot(x - cx, y - cy) < NEAR_DISTANCE;
        if (moodRef.current === "sleep" && !near) return;
        if (near) {
          setMood("alert");
          scheduleSleep();
        } else if (moodRef.current === "alert") {
          setMood("sit");
          scheduleSleep();
        }
        if (Math.abs(x - cx) > 6) setFlip(x < cx);
      });
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      clearTimeout(sleepTimer.current);
      clearTimeout(barkTimer.current);
      cancelAnimationFrame(frame);
    };
  }, [scheduleSleep]);

  const effectiveMood: Mood = excited ? "alert" : mood;

  useEffect(() => {
    if (effectiveMood === "sleep" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = () => {
      timer = setTimeout(() => {
        setBlink(true);
        timer = setTimeout(() => {
          setBlink(false);
          loop();
        }, 140);
      }, 2600 + Math.random() * 3400);
    };
    loop();
    return () => clearTimeout(timer);
  }, [effectiveMood]);

  useEffect(() => {
    if (effectiveMood !== "alert" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setWag(false);
      return;
    }
    const interval = setInterval(() => setWag((value) => !value), excited ? 180 : 260);
    return () => clearInterval(interval);
  }, [effectiveMood, excited]);

  const pet = () => {
    const seq = ++petSeq.current;
    setMood("alert");
    setHopId(seq);
    setBarkId(seq);
    scheduleSleep();
    clearTimeout(barkTimer.current);
    barkTimer.current = setTimeout(() => {
      if (petSeq.current === seq) setBarkId(undefined);
    }, starHref ? 2800 : 1100);
  };

  const pose: Pose = effectiveMood === "sleep" ? "sleep" : effectiveMood === "alert" ? (wag ? "standWag" : "stand") : wag ? "sitWag" : "sit";

  const paths = useMemo(() => {
    const grouped: Record<string, string> = {};
    DOG[pose].forEach((row, y) => {
      [...row].forEach((ch, x) => {
        if (ch === ".") return;
        const fill = SHIBA_COLORS[blink && ch === "k" ? "c" : ch];
        if (!fill) return;
        grouped[fill] = `${grouped[fill] ?? ""}M${x} ${y}h1v1h-1z`;
      });
    });
    return Object.entries(grouped);
  }, [pose, blink]);

  return (
    <div ref={rootRef} className={`onboarding-pup${className ? ` ${className}` : ""}`}>
      <button type="button" className="onboarding-pup-trigger" aria-label={t("onboarding.petPup")} onClick={pet}>
        <span className="onboarding-pup-shadow" aria-hidden="true" />
        <span key={hopId ? `hop-${hopId}` : "hop"} className={`onboarding-pup-hop${hopId ? " is-hopping" : ""}`}>
          <span className={`onboarding-pup-sprite${flip && !excited ? " is-flipped" : ""}`} aria-hidden="true">
            <svg width={48} height={33} viewBox="0 0 16 11" shapeRendering="crispEdges">
              {paths.map(([fill, d]) => (
                <path key={fill} d={d} fill={fill} />
              ))}
            </svg>
          </span>
        </span>
        {effectiveMood === "sleep" ? (
          <span className="onboarding-pup-sleep" aria-hidden="true">
            z
          </span>
        ) : null}
      </button>
      {barkId ? (
        starHref ? (
          <a key={`bark-${barkId}`} className="onboarding-pup-bubble is-link" href={starHref} target="_blank" rel="noreferrer">
            {t("settings.about.pupStar")}
          </a>
        ) : (
          <span key={`bark-${barkId}`} className="onboarding-pup-bubble" aria-hidden="true">
            {t("onboarding.pupBark")}
          </span>
        )
      ) : null}
    </div>
  );
}
