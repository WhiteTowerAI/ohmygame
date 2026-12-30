// Quiet pixel Shiba pup perched on the Onboarding card and Settings › About card rim: rests calmly, wags when the
// pointer approaches, naps when idle, and hops + barks when petted. Respects prefers-reduced-motion.
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Christmas } from "../christmas.tsx";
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

function pixels(rows: readonly string[], colors: Readonly<Record<string, string>>, blink = false) {
  const grouped: Record<string, string> = {};
  rows.forEach((row, y) => {
    [...row].forEach((ch, x) => {
      const fill = colors[blink && ch === "k" ? "c" : ch];
      if (fill) grouped[fill] = `${grouped[fill] ?? ""}M${x} ${y}h1v1h-1z`;
    });
  });
  return Object.entries(grouped).map(([fill, d]) => <path key={fill} d={d} fill={fill} />);
}

const NEAR_DISTANCE = 150;
const SLEEP_AFTER_MS = 18_000;

export function OnboardingPup({ className, excited = false, silent = false, seasonal = false }: {
  className?: string;
  excited?: boolean;
  silent?: boolean;
  seasonal?: boolean;
}) {
  const christmas = useContext(Christmas) && seasonal;
  const rootRef = useRef<HTMLDivElement>(null);
  const [mood, setMood] = useState<Mood>("sit");
  const [flip, setFlip] = useState<boolean>();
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
    scheduleSleep();
    if (silent) return;
    setBarkId(seq);
    clearTimeout(barkTimer.current);
    barkTimer.current = setTimeout(() => {
      if (petSeq.current === seq) setBarkId(undefined);
    }, 1100);
  };

  const pose: Pose = effectiveMood === "sleep" ? "sleep" : effectiveMood === "alert" ? (wag ? "standWag" : "stand") : wag ? "sitWag" : "sit";

  const sprite = useMemo(() => pixels(DOG[pose], SHIBA_COLORS, blink), [pose, blink]);

  return (
    <div ref={rootRef} className={`onboarding-pup${className ? ` ${className}` : ""}`}>
      {christmas ? <ChristmasScene /> : null}
      <button type="button" className="onboarding-pup-trigger" aria-label={t("onboarding.petPup")} onClick={pet}>
        <span className="onboarding-pup-shadow" aria-hidden="true" />
        <span key={hopId ? `hop-${hopId}` : "hop"} className={`onboarding-pup-hop${hopId ? " is-hopping" : ""}`}>
          <span className={`onboarding-pup-sprite${(flip ?? christmas) && !excited ? " is-flipped" : ""}`} aria-hidden="true">
            <svg width={48} height={33} viewBox="0 0 16 11" shapeRendering="crispEdges">
              {sprite}
              {christmas && pose !== "sleep" ? <Scarf /> : null}
            </svg>
          </span>
        </span>
        {effectiveMood === "sleep" ? (
          <span className="onboarding-pup-sleep" aria-hidden="true">
            z
          </span>
        ) : null}
      </button>
      {barkId && !silent ? (
        <span key={`bark-${barkId}`} className="onboarding-pup-bubble" aria-hidden="true">
          {t("onboarding.pupBark")}
        </span>
      ) : null}
    </div>
  );
}

// Home has a decorative seated pup. Welcome keeps its pet button, poses and keyboard interaction.
const FESTIVE_COLORS = {
  ...SHIBA_COLORS,
  F: "#116147", G: "#17825c", g: "#4ea763", h: "#8acd86", r: "#ef4341", R: "#be2632", p: "#fd7972",
  o: "#ec951e", y: "#ffd057", a: "#ffeda3", s: "#e0f2f6", c: "#9ec9d9", T: "#944f30",
};

const TREE = [
  "........h........",
  ".......hgG.......",
  ".......gsGG......",
  "......ssscFG.....",
  ".....cgGGrGG.....",
  "....GGGyGGGFF....",
  "......hGGFF......",
  ".....hrrgGGG.....",
  "....hgGGGyaGG....",
  "...gssgGGGFGGG...",
  "..ssccssGGFGGFF..",
  "....gGcscFFrF....",
  "...hgyGGGGGGGG...",
  "..hGGGgGryGGssG..",
  ".sgGrrGGGGsscGFF.",
  "ssgGGGFsscFGGGGFF",
  "..GFGFFFFGGFFFG..",
  ".......eTT.......",
  ".......eTT.......",
];

const SCARF = ["........rr", ".......prrrr", "....prrrrRRrr", "...rrwrr", "...rw.r"];
const GIFT = ["..yp.yp..", "..oyyo...", "prrryyrrr", "rrrryyrrr", ".RRRooRR.", ".prryyrR.", ".rrryyrR.", ".rrryyrR."];
const STAR = ["..y..", "..a..", "yyayy", ".yay.", ".o.o."];

function Scarf() {
  return <g transform="translate(0 4)">{pixels(SCARF, FESTIVE_COLORS)}</g>;
}

const ChristmasScene = memo(function ChristmasScene({ home = false }: { home?: boolean }) {
  return (
    <svg className="christmas-scene" viewBox="0 0 55 25" shapeRendering="crispEdges" aria-hidden="true">
      <path className="christmas-flakes" fill="var(--flake)" d="M3 11h1v1h-1zM15 5h1v1h-1zM26 9h1v1h-1zM49 8h1v1h-1zM34 2h1v1h-1zM21 16h1v1h-1z" />
      <path d="M9 24h9v1H9zm16 0h7v1h-7zm9 0h15v1H34z" fill="var(--snow)" />
      {home ? (
        <g transform="translate(3 14)">
          <g className="christmas-pup">
            <g className="christmas-sit">{pixels(DOG.sit, SHIBA_COLORS)}</g>
            <g className="christmas-wag">{pixels(DOG.sitWag, SHIBA_COLORS)}</g>
            <Scarf />
          </g>
        </g>
      ) : null}
      <g transform="translate(22 17)">
        <g className="christmas-gift">{pixels(GIFT, FESTIVE_COLORS)}</g>
      </g>
      <g transform="translate(33 6)">{pixels(TREE, FESTIVE_COLORS)}</g>
      <g transform="translate(39 1)">
        <g className="christmas-star">{pixels(STAR, FESTIVE_COLORS)}</g>
      </g>
      <path fill="#fad471" d="M32 10h1v1h1v1h-1v1h-1v-1h-1v-1h1zM8 7h1v1h1v1H9v1H8V9H7V8h1z" />
      <path fill="#ff544b" className="christmas-heart" d="M19 10h2v1h1v-1h2v3h-1v1h-1v1h-1v-1h-1v-1h-1z" />
    </svg>
  );
});

export function HomeChristmasPup() {
  if (!useContext(Christmas)) return null;
  return (
    <span className="christmas-perch">
      <ChristmasScene home />
    </span>
  );
}

/** Compact inline Shiba pup sharing the same pixel sprites: wags when excited and hops/barks on click without remounting. */
export function InlinePup({ excited = false }: { excited?: boolean }) {
  const [wag, setWag] = useState(false);
  const [hopping, setHopping] = useState(false);
  const [barking, setBarking] = useState(false);
  const hopTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const barkTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!excited || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setWag(false);
      return;
    }
    const interval = setInterval(() => setWag((value) => !value), 180);
    return () => clearInterval(interval);
  }, [excited]);

  useEffect(
    () => () => {
      clearTimeout(hopTimer.current);
      clearTimeout(barkTimer.current);
    },
    [],
  );

  const sprite = useMemo(() => pixels(wag ? DOG.sitWag : DOG.sit, SHIBA_COLORS), [wag]);

  const pet = () => {
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setHopping(true);
      clearTimeout(hopTimer.current);
      hopTimer.current = setTimeout(() => setHopping(false), 360);
    }
    setBarking(true);
    clearTimeout(barkTimer.current);
    barkTimer.current = setTimeout(() => setBarking(false), 1100);
  };

  return (
    <button type="button" className="inline-pup" aria-label={t("onboarding.petPup")} onClick={pet}>
      <span className={`inline-pup-hop${hopping ? " is-hopping" : ""}`} aria-hidden="true">
        <svg width={22} height={15} viewBox="0 0 16 11" shapeRendering="crispEdges">
          {sprite}
        </svg>
      </span>
      {barking ? (
        <span className="inline-pup-bubble" aria-hidden="true">
          {t("onboarding.pupBark")}
        </span>
      ) : null}
    </button>
  );
}
